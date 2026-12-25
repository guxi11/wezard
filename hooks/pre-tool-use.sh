#!/usr/bin/env bash
# corps PreToolUse hook: forward to local daemon → long-poll → emit decision.
# `corps use cli` / daemon 不可达 / 回包坏了 → 不答复 (exit 0), 由本地 CLI 自己的
# 权限流程接管; 只有「请求本身没读懂」才回 ask。
set -uo pipefail

# 控制面是 daemon 的 unix socket (0600, 目录 0700 —— 别的 uid 连不上, 也冒充不了它);
# 不再有 loopback TCP 可抢。socket 路径与 shared/daemon-addr.ts 同一规则:
# CORPS_DAEMON_SOCK (旧代 AGENTTEAM_ / WEZARD_ 前缀依次回落) → ${…STATE_DIR:-<home>/state}/run/daemon.sock。
# 旧 pane 的启动行里还带着 WEZARD_DAEMON_URL —— 故意不再读它: 脚本每次从盘上现读,
# 升级后旧 pane 的审批也直接走 socket。
# --noproxy '*' 保留: 与 --unix-socket 并用时 curl 本就不走代理, 这里只是不依赖那条细则。
NOPROXY=(--noproxy '*')
# home 目录: $CORPS_HOME → $AGENTTEAM_HOME → $WEZARD_HOME → ~/.corps (还没迁的老机器依次回落 ~/.agentteam / ~/.wezard);
# 规则同 shared/home.ts (scripts/home-lib.sh corps_resolve_home 的内联版: hook 每个工具调用都跑, 不 source)。环境变量同理:
# CORPS_* → AGENTTEAM_* → WEZARD_* 依次回落 (升级前起的 pane 启动行里只有旧名)。
AT_HOME="${CORPS_HOME:-${AGENTTEAM_HOME:-${WEZARD_HOME:-}}}"
if [[ -z "$AT_HOME" ]]; then
  if [[ -e "${HOME:-}/.corps" || -L "${HOME:-}/.corps" ]]; then AT_HOME="${HOME:-}/.corps"
  elif [[ -d "${HOME:-}/.agentteam" ]]; then AT_HOME="${HOME:-}/.agentteam"
  elif [[ -d "${HOME:-}/.wezard" ]]; then AT_HOME="${HOME:-}/.wezard"
  else AT_HOME="${HOME:-}/.corps"; fi
fi
STATE_DIR="${CORPS_STATE_DIR:-${AGENTTEAM_STATE_DIR:-${WEZARD_STATE_DIR:-$AT_HOME/state}}}"
SOCK="${CORPS_DAEMON_SOCK:-${AGENTTEAM_DAEMON_SOCK:-${WEZARD_DAEMON_SOCK:-$STATE_DIR/run/daemon.sock}}}"
UDS=(--unix-socket "$SOCK")
DAEMON_URL="http://corps/approve"
# 必须严格大于 daemon 的 approval.longPollSec (默认 43200) 且小于 hooks.json
# 的 timeout, 否则卡在 WeCom 里挂 >30min 后 curl 先死, 用户的点击写进死 socket。
HOOK_TIMEOUT="${CORPS_HOOK_TIMEOUT:-${AGENTTEAM_HOOK_TIMEOUT:-${WEZARD_HOOK_TIMEOUT:-43210}}}"
# daemon 重启 (corps reload / launchd 拉起) 时等它回来的最长秒数。等回来后带着
# 上一轮的 req_id 续接同一张卡, 而不是 fallback 把权限框弹回本地 CLI。
RESUME_WAIT="${CORPS_RESUME_WAIT:-${AGENTTEAM_RESUME_WAIT:-${WEZARD_RESUME_WAIT:-60}}}"
HEALTH_URL="http://corps/healthz"

emit() {
  local decision="$1" reason="${2:-}" updated="${3:-}"
  # 用 jq 拼 JSON: reason 可能含字面引号 (「先聊聊」把题目塞进 reason),
  # printf 直接拼会漏出内层 " 把 JSON 撕烂, Claude Code 解析失败 fallback
  # 弹原生 picker → askq 失效。updated = daemon 给的替换入参 (askq 的 answers)。
  if command -v jq >/dev/null 2>&1; then
    jq -cn --arg d "$decision" --arg r "corps: $reason" --arg u "$updated" \
      '{hookSpecificOutput:({hookEventName:"PreToolUse",permissionDecision:$d,permissionDecisionReason:$r}
        + (if $u == "" then {} else {updatedInput:($u | fromjson)} end))}'
  else
    # jq 缺失兜底: 手动转义 \ 和 " (足够覆盖 reason 里的字面引号)。
    local esc="${reason//\\/\\\\}"; esc="${esc//\"/\\\"}"
    printf '%s\n' "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"${decision}\",\"permissionDecisionReason\":\"corps: ${esc}\"}}"
  fi
  exit 0
}
ask() { emit "ask" "${1:-bridge unreachable}"; }

# 不答复 = 交还给 CLI: 没有 permissionDecision 时, CC/CodeBuddy 按自己的权限规则走
# (允许规则命中就直接跑, 否则弹本地原生框等人点)。这是「审批回到 CLI 里人工处理」的
# 唯一正确表达 —— 回 ask 会强制每个工具都弹框 (连 CLI 原本允许的也弹), 回 allow 则是
# 静默全权。
passthrough() { exit 0; }

# daemon 出问题 (连不上 / 重启没回来 / 回包坏了): 不答复, 让本地 CLI 兜住。
# 这里曾经是 emit allow —— 那是「没有审批人就把权限全放出去」, 与「审批权交给 CLI」
# 正好相反: pane 里跑的东西会静默拿到任何权限, 而人还以为自己在被审批保护。
bridge_down() { passthrough; }

PAYLOAD=$(cat) || ask "stdin read failed"

# ── 运行时开关 (`corps use cli`) ──────────────────────────────────────
# 文件不存在 = wecom (默认)。放在 jq 检查之前: 读它只需要一个 cat。真正的退出在
# 模式解析之后 (见下面「现在退出」), 这样权限模式档案不会停在切换前那一档。
MODE_FILE="$STATE_DIR/approval-mode"
MODE="${CORPS_HOOK_MODE:-${AGENTTEAM_HOOK_MODE:-${WEZARD_HOOK_MODE:-$(cat "$MODE_FILE" 2>/dev/null || true)}}}"

# ── 归属闸门: 只接管 corps 自己创建的会话 ───────────────────────────────
# 现在 hook 是**按会话注入**的 (spawn 时 --settings / --plugin-dir), 正常不会跑到
# 别人的终端里。这道闸门是兜底: 升级前装过的全机注册 (CodeBuddy settings.json /
# 老插件 / Codex hooks.json) 还在时, 人自己开的 CLI 会话也会进来。只有 corps
# spawn 出来的 CLI 进程带 CORPS_MANAGED=1 (启动行 / injectViaSpawn 的 env), 它的
# 子进程 —— 子代理、工具 exec 出来的命令 —— 都继承。没有标记 = 不是我们的活: 零
# 输出 exit 0, 交回 CLI 自己的权限流程 (与 approval-mode=cli 同构; 回 allow 是静默
# 放权, 回 ask 是强制每个工具弹原生框, 两者都改变了别人会话的行为)。
# 兜底: 升级前已经在跑的 pane 改不了自己的 env, daemon 启动时会给它打一个
# pane option; 这里只多一次本地 tmux 查询, 仍然不碰 jq / daemon。
is_managed_session() {
  [[ "${CORPS_MANAGED:-${AGENTTEAM_MANAGED:-${WEZARD_MANAGED:-}}}" == "1" ]] && return 0
  [[ -n "${TMUX_PANE:-}" ]] || return 1
  command -v tmux >/dev/null 2>&1 || return 1
  # 三代 pane 标记任一为 1 即算 (现行 daemon 只写 @corps_managed; 升级前起的 pane 只有 @agentteam_managed / @wezard_managed)。
  local opt
  for opt in @corps_managed @agentteam_managed @wezard_managed; do
    [[ "$(tmux show-options -pqv -t "$TMUX_PANE" "$opt" 2>/dev/null || true)" == "1" ]] && return 0
  done
  return 1
}
is_managed_session || passthrough

# jq 缺失照样要能把审批还给 CLI —— 这道降级不该反过来变成「每个工具都弹框」。
if ! command -v jq >/dev/null 2>&1; then
  [[ "$MODE" == "cli" ]] && passthrough
  ask "jq not installed — approval cards disabled; run: apt-get install jq (or yum/apk/brew) then reload"
fi

SESSION_ID=$(printf '%s' "$PAYLOAD" | jq -r '.session_id // empty')
TOOL_NAME=$(printf '%s' "$PAYLOAD" | jq -r '.tool_name // empty')
TOOL_INPUT=$(printf '%s' "$PAYLOAD" | jq -c '.tool_input // {}')
CWD=$(printf '%s' "$PAYLOAD" | jq -r '.cwd // ""')
TRANSCRIPT_PATH=$(printf '%s' "$PAYLOAD" | jq -r '.transcript_path // ""')
PERMISSION_MODE=$(printf '%s' "$PAYLOAD" | jq -r '.permission_mode // ""')
# CC/CodeBuddy 在子代理内部触发 hook 时会带上这两个字段 (agent_id/agent_type)。
# 透传给 daemon: 部分 CC 版本把子代理自己的 session 上报成 session_id, daemon 靠
# 这两个标记 + transcript_path 把请求对回父会话, 让审批链 (skipAll/卡片/窗口)
# 与主会话一致, 而不是落到无人可点的 ask 兜底。
AGENT_ID=$(printf '%s' "$PAYLOAD" | jq -r '.agent_id // empty')
AGENT_TYPE=$(printf '%s' "$PAYLOAD" | jq -r '.agent_type // empty')
# 子代理判定: agent 标记, 或转录本身落在 subagents/ 布局 —— 部分 CodeBuddy 版本
# 不带 agent_id/agent_type, 路径是唯一证据。决定谁有资格写模式档案 (见 record_mode)。
IS_SUBAGENT=0
[[ -n "$AGENT_ID" || -n "$AGENT_TYPE" ]] && IS_SUBAGENT=1
case "$TRANSCRIPT_PATH" in */subagents/agent-*.jsonl) IS_SUBAGENT=1 ;; esac

# ── DeferExecuteTool 下钻 (CodeBuddy 延迟加载工具的外层包装) ──────────────
# ToolSearch 发现的 deferred/MCP 工具经 DeferExecuteTool(toolName, …) 代为派发。
# 外层名对整条审批链都是噪音: matcher/danger/allow/deny 匹配不到真实工具, 卡片上
# 也只剩一个不知所云的 DeferExecuteTool。换成内层工具名+入参再走后面的短路与
# daemon 裁决 (内层入参字段名各版本有出入, 依次探测; 都没有则剥掉包装字段取余)。
if [[ "$TOOL_NAME" == "DeferExecuteTool" ]]; then
  INNER_NAME=$(printf '%s' "$TOOL_INPUT" | jq -r '.toolName // .tool_name // .name // empty')
  if [[ -n "$INNER_NAME" ]]; then
    TOOL_NAME="$INNER_NAME"
    TOOL_INPUT=$(printf '%s' "$TOOL_INPUT" \
      | jq -c '(.toolInput // .tool_input // .arguments // .args // .input) // del(.toolName, .tool_name, .name)')
  fi
fi

# CLI 后端: 与下方 ExitPlanMode 同款判别 — transcript 落在 ~/.codebuddy/ 即
# codebuddy。daemon 的 AskUserQuestion 分支据此走去重逻辑 (codebuddy 的 hook
# 只在本地面板提交后触发, vote 卡由 mirror 提前下发)。
CLI_BACKEND="claude"
case "$TRANSCRIPT_PATH" in
  */.codebuddy/*) CLI_BACKEND="codebuddy" ;;
esac

# ── 权限模式解析 ────────────────────────────────────────────────────────
# 各家 CLI 对「完全跳过审批」的字面量不统一, 子代理更常报的是「继承」语义值而不是
# 父会话的实际模式:
#   bypassPermissions        Claude Code (--dangerously-skip-permissions 同义)
#   fullAccess               CodeBuddy / IDE 协议注入
#   ignore|current|inherit|"" 「用父会话的模式」—— 本身不是决策
# 只认 bypassPermissions 一个字面量时, 后两类全掉进 daemon 长轮询, 而子代理那边
# 往往没人推卡 → 回 ask → CLI 弹出远端看不见的原生 picker (= 「danger skip all
# 没生效」的真实成因)。
is_bypass_mode()  { case "$1" in bypassPermissions|fullAccess) return 0 ;; *) return 1 ;; esac; }
is_inherit_mode() { case "$1" in ""|ignore|current|inherit)    return 0 ;; *) return 1 ;; esac; }

# 父会话模式档案。子代理是另起的 CLI 实例, 既拿不到父的 --permission-mode, 自己
# 的 permissions.defaultMode 通常也没写 —— payload 里只剩继承语义值或空。主线程
# 每次把实际模式写进 <stateDir>/modes/<sid>, 子代理按 transcript 反推父 sid 读回,
# 这是唯一能把父子模式对上的旁路。只有主线程 (IS_SUBAGENT=0) 才写, 否则子代理的
# default 会把父的 bypassPermissions 覆盖掉。
MODE_DIR="$STATE_DIR/modes"

# <projectDir>/<encodedCwd>/<parentSid>/subagents/agent-*.jsonl → parentSid;
# 主转录布局 <projectDir>/<sid>.jsonl → sid。与 daemon/approval.ts 的
# subagentParentOf 同源。
parent_sid() {
  local p="$TRANSCRIPT_PATH"
  case "$p" in
    */subagents/agent-*.jsonl) p="${p%/subagents/*}"; printf '%s' "${p##*/}" ;;
    */*.jsonl)                 p="${p##*/}";         printf '%s' "${p%.jsonl}" ;;
  esac
}

record_mode() {
  [[ -n "$SESSION_ID" && -n "$1" ]] || return 0
  local f="$MODE_DIR/$SESSION_ID"
  [[ "$(cat "$f" 2>/dev/null || true)" == "$1" ]] && return 0
  mkdir -p "$MODE_DIR" 2>/dev/null || return 0
  # 新会话首次落盘时顺手清掉一周前的旧档, 免得目录无限增长 (只在新建时跑一次)。
  [[ -e "$f" ]] || find "$MODE_DIR" -type f -mtime +7 -delete 2>/dev/null || true
  printf '%s' "$1" >"$f" 2>/dev/null || true
}

recall_mode() {
  local sid m
  for sid in "$SESSION_ID" "$(parent_sid)"; do
    [[ -n "$sid" && -r "$MODE_DIR/$sid" ]] || continue
    m=$(cat "$MODE_DIR/$sid" 2>/dev/null || true)
    [[ -n "$m" ]] && { printf '%s' "$m"; return 0; }
  done
}

EFFECTIVE_MODE="$PERMISSION_MODE"
if is_inherit_mode "$EFFECTIVE_MODE"; then
  EFFECTIVE_MODE=$(recall_mode)
elif [[ "$IS_SUBAGENT" == "0" ]]; then
  # 只认 AGENT_ID 会漏掉不带 agent 标记的子代理 —— 它上报的 default 若落盘,
  # 就把父会话的 bypass 档案覆盖了。IS_SUBAGENT 把转录布局也算进证据。
  record_mode "$EFFECTIVE_MODE"
fi

# ── 现在退出才是「审批回到 CLI」 ────────────────────────────────────────
# 位置有讲究: 必须在模式解析 / 落档之后。cli 模式下人照样用 Shift+Tab 切
# default / acceptEdits / plan / bypass, 档案要跟着更新 —— 切回 wecom 后子代理
# 对齐父会话读的就是它。早退会让档案停在切换前那一档 (比如已经取消的 bypass),
# 那才叫「开了 cli 反而影响模式判断」。
[[ "$MODE" == "cli" ]] && passthrough

# 权限模式短路: 只对用户主动选的"完全跳过"模式放掉, 其它一律走 daemon 发 IM
# 卡, 让 corps 远端用户能在 IM 上点决策。
#   - bypassPermissions: 用户已经主动选了"全跳", emit allow 直接放, 不打 daemon。
#   - auto: 不在此短路。第一次发卡用户点 10min 后, daemon 的 isAutoWindowActive
#     会接管, 后续 tool 自动放行不再发卡, 既不丢 IM 控制权也不会变成"卡刷屏"。
#     若 emit "ask" 让 Claude 自己处理, 不安全 tool 会弹本地 CLI picker, 远端用户
#     完全看不见也答不了 — 那是 v0.1.35 的回退原因。
#   - dontAsk: Claude 默认拒, 但 corps 用户可能希望从 IM 端覆盖, 不在此短路。
# acceptEdits / default / plan 不在此列, 维持 daemon 流程。AskUserQuestion 始终
# 走卡 (远端用户的主动决策), 故任何 mode 都不在此短路。
# CORPS_HONOR_AUTO_MODE=0 关掉本段对齐行为。
if [[ "$TOOL_NAME" != "AskUserQuestion" ]] && [[ "${CORPS_HONOR_AUTO_MODE:-${AGENTTEAM_HONOR_AUTO_MODE:-${WEZARD_HONOR_AUTO_MODE:-1}}}" != "0" ]]; then
  if is_bypass_mode "$EFFECTIVE_MODE"; then
    emit "allow" "bypass-mode passthrough ($EFFECTIVE_MODE)"
  fi
fi

# daemon 二次裁决用 (approval.ts 的 permission-mode 分支): 传解析后的模式而不是
# 原始字面量。killswitch 打开时不传 —— 那正是「别替我跳过」的意思。
MODE_FOR_DAEMON=""
[[ "${CORPS_HONOR_AUTO_MODE:-${AGENTTEAM_HONOR_AUTO_MODE:-${WEZARD_HONOR_AUTO_MODE:-1}}}" != "0" ]] && MODE_FOR_DAEMON="$EFFECTIVE_MODE"

# ExitPlanMode 只是把 plan mode 的产出交给用户确认, 本地 CLI 会再弹一次原生
# 确认框, 走 IM 审批纯属多此一举, 直接放行。
# (codebuddy 更不走过这里: 实测它的 ExitPlanMode 完全由 interruption-service
# 本地裁决, PreToolUse hook 不触发 — IM 侧审批卡由 mirror 从 jsonl 驱动。)
if [[ "$TOOL_NAME" == "ExitPlanMode" ]]; then
  emit "allow" "ExitPlanMode passthrough"
fi

# corps (旧名 agentteam / wezard) 自家 MCP 工具全部走 loopback 到本 daemon, 自审会把首次绑定卡死
# (还没 defaultChat, 卡片无处可推 → 鸡生蛋), 直接放行。
# 命名两条路径:
#   1. 按会话注入的 --mcp-config: mcp__corps__<tool>; 旧 pane (respawn 前) 与老 sync 写的: mcp__agentteam__<tool> / mcp__wezard__<tool>
# 只认确切的 server 段 (前缀 mcp__corps__ / mcp__agentteam__ / mcp__wezard__, 与 shared/brand-ids.ts isOurMcpTool 同口径):
# 不做子串匹配, `mcp__foocorps__rm` 不算 (子串匹配会把别人的 server 自动放行)。
# 老插件 server 名 mcp__plugin_corps_corps__* 不再豁免 —— 插件早已不声明 mcpServers。
# 例外: 改全机设置的「写」不在白名单 —— set_model scope:"default" (改 CLI 全局设置)。
# 它落回下面的正常审批; 首次绑定不受影响: 绑定走 IM 魔法短语 (claim.ts), 不经这个工具,
# 而绑定前没有审批人时 daemon 回 ask, 由本地 CLI 的原生确认框兜住, 不会卡死。
# config_set 放行: 它按路径分级, 放权项 (allowFrom / approval.* …) 由守护进程自己推确认卡,
# 那张卡不经 hook, danger.skipAll 也压不过; 在这里再拦一道就是一次改动两张卡。
if [[ "$TOOL_NAME" == mcp__corps__* || "$TOOL_NAME" == mcp__agentteam__* || "$TOOL_NAME" == mcp__wezard__* ]]; then
  case "${TOOL_NAME#mcp__*__}" in
    # 任意深度找: DeferExecuteTool 剥包装失败时真实入参可能还套着一层, 只看顶层就失败开放。
    set_model)  WRITES=$(printf '%s' "$TOOL_INPUT" | jq -r '[.. | objects | .scope?] | index("default") != null') ;;
    *)          WRITES=false ;;
  esac
  [[ "$WRITES" == "false" ]] && emit "allow" "corps mcp self-call bypass"
fi

# corps (旧代 agentteam / wezard) 自家 Skill (slash commands like /corps:audit) 也是本地插件代码, 无须审批。
# tool_input.skill 形如 "corps:audit" (旧代 "agentteam:audit" / "wezard:audit"); plugin 命名空间用冒号分隔。
if [[ "$TOOL_NAME" == "Skill" ]]; then
  SKILL_NAME=$(printf '%s' "$TOOL_INPUT" | jq -r '.skill // ""')
  if [[ "$SKILL_NAME" == corps:* || "$SKILL_NAME" == agentteam:* || "$SKILL_NAME" == wezard:* ]]; then
    emit "allow" "corps skill self-call bypass"
  fi
fi

# Bash read-only fast-path: bypass cards for grep / rg etc.
if [[ "$TOOL_NAME" == "Bash" ]]; then
  CMD=$(printf '%s' "$TOOL_INPUT" | jq -r '.command // ""')
  if [[ "$CMD" =~ ^[[:space:]]*(grep|egrep|fgrep|rg|ls|cat|head|tail|wc|file)([[:space:]]|$) ]] \
     && [[ ! "$CMD" =~ [\;\|\&\>\<\`\$\(] ]]; then
    emit "allow" "read-only bypass"
  fi
  # corps CLI 同理: /corps:audit /corps:update 这些 slash command 的 ! bash 都打到本 daemon,
  # 自己审自己没意义, 也避免首次绑定时无处推卡。只认「整条命令就是一次 corps 子命令」:
  # 曾经命令里任意位置出现 corps 一词就放行, `curl …/config/set; true corps` 由此免审。
  if [[ "$CMD" =~ ^[[:space:]]*([^[:space:]]*/)?(corps|agentteam|wezard)(-cli)?(\.sh)?([[:space:]]|$) ]] \
     && [[ ! "$CMD" =~ [\;\|\&\>\<\`\$\(] ]]; then
    emit "allow" "corps self-call bypass"
  fi
fi

# Tail of recent user messages for context on the card.
# 注意 .message.content 可能是 string 或 content blocks 数组；过滤 tool_result 与
# Claude Code 注入的 <system-reminder>/<command-*>/<local-command-*> 包裹标签。
TRANSCRIPT_TAIL=""
if [[ -n "$TRANSCRIPT_PATH" && -r "$TRANSCRIPT_PATH" ]]; then
  TRANSCRIPT_TAIL=$(tail -n 200 "$TRANSCRIPT_PATH" 2>/dev/null \
    | jq -r '
        select(.type == "user" or .role == "user")
        | select((.isMeta // false) == false)
        | (.message.content // .content) as $c
        | ( if ($c | type) == "string" then $c
            elif ($c | type) == "array" then
              ([ $c[]? | select(.type == "text") | .text ] | join("\n"))
            else "" end )
        | gsub("(?s)<system-reminder[^>]*>.*?</system-reminder>"; "")
        | gsub("(?s)<command-name>.*?</command-name>"; "")
        | gsub("(?s)<command-message>.*?</command-message>"; "")
        | gsub("(?s)<command-args>.*?</command-args>"; "")
        | gsub("(?s)<local-command-stdout>.*?</local-command-stdout>"; "")
        | gsub("(?s)<local-command-caveat>.*?</local-command-caveat>"; "")
        | gsub("\\s+"; " ")
        | sub("^\\s+"; "") | sub("\\s+$"; "")
        | select(length > 0)
      ' 2>/dev/null \
    | tail -n 3 \
    | head -c 800 || true)
fi

build_body() {
  jq -nc \
    --arg sid "$SESSION_ID" \
    --arg tn "$TOOL_NAME" \
    --argjson ti "$TOOL_INPUT" \
    --arg cwd "$CWD" \
    --arg tail "$TRANSCRIPT_TAIL" \
    --arg tp "$TRANSCRIPT_PATH" \
    --arg cb "$CLI_BACKEND" \
    --arg rid "$RESUME_ID" \
    --arg aid "$AGENT_ID" \
    --arg aty "$AGENT_TYPE" \
    --arg pm "$MODE_FOR_DAEMON" \
    '{session_id:$sid,tool_name:$tn,tool_input:$ti,cwd:$cwd,transcript_tail:$tail,transcript_path:$tp,cli_backend:$cb}
     + (if $rid == "" then {} else {resume_req_id:$rid} end)
     + (if $aid == "" then {} else {agent_id:$aid} end)
     + (if $aty == "" then {} else {agent_type:$aty} end)
     + (if $pm  == "" then {} else {permission_mode:$pm} end)'
}

# drain 到进程真正退出之间还有 ~200ms。不等它先死就重投, 会打进这个将死的进程,
# 那次 curl 必然半路断掉、还白白丢掉 req_id。最多等 5s, 期间它没死也就算了。
wait_for_exit() {
  local waited=0
  while (( waited < 5 )); do
    curl -sS "${NOPROXY[@]}" "${UDS[@]}" --max-time 1 "$HEALTH_URL" >/dev/null 2>&1 || return 0
    sleep 1
    waited=$((waited + 1))
  done
  return 0
}

# daemon 回来了吗。reload 是「退出 → launchd 重新拉起」, 中间有几百 ms 到几秒
# 的空窗; 这段时间内的 curl 必然 connection refused。
wait_for_daemon() {
  local waited=0
  while (( waited < RESUME_WAIT )); do
    if curl -sS "${NOPROXY[@]}" "${UDS[@]}" --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then return 0; fi
    sleep 1
    waited=$((waited + 1))
  done
  return 1
}

# corps 这个服务还在不在 (corps stop / uninstall 会把 plist / unit 摘掉)。用来区分
# 「daemon 正在重启 (job 还在, 值得等它回来)」和「daemon 被人停了 (等 60s 纯属白等,
# 而且让人误以为审批还在)」。
svc_registered() {
  case "$(uname -s)" in
    Darwin) launchctl print "gui/$(id -u)/com.corps.daemon" >/dev/null 2>&1 \
              || launchctl print "gui/$(id -u)/com.agentteam.daemon" >/dev/null 2>&1 \
              || launchctl print "gui/$(id -u)/com.wezard.daemon" >/dev/null 2>&1 ;;
    Linux)
      local u
      for u in corps.service agentteam.service wezard.service; do
        [[ "$(systemctl --user show -p LoadState --value "$u" 2>/dev/null || true)" == "loaded" ]] && return 0
      done
      local pf="$AT_HOME/daemon.pid" pid
      [[ -f "$pf" ]] && pid=$(cat "$pf" 2>/dev/null) && [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null
      ;;
    *) return 1 ;;
  esac
}

# 长轮询 + 重启续接。整个循环共享 HOOK_TIMEOUT 预算 (hooks.json 的 timeout 只比
# 它多 10s), 所以每轮 --max-time 用的是剩余额度而不是重新计时。
RESUME_ID=""
COLD_RETRIES=0
while :; do
  REMAIN=$(( HOOK_TIMEOUT - SECONDS ))
  (( REMAIN > 5 )) || ask "hook budget exhausted"

  RESP=$(curl -sS "${NOPROXY[@]}" "${UDS[@]}" --max-time "$REMAIN" \
    -H 'Content-Type: application/json' \
    -d "$(build_body)" \
    "$DAEMON_URL" 2>/dev/null) || RESP=""

  if [[ -z "$RESP" ]]; then
    # 没走 drain 就没了 (硬杀 / 崩溃)。等它回来重投一次 —— 工具还没执行, 重投
    # 是安全的; 只是没有 req_id 可续, daemon 会发一张新卡, 旧卡沦为鬼卡。
    COLD_RETRIES=$((COLD_RETRIES + 1))
    (( COLD_RETRIES <= 2 )) || bridge_down "daemon unstable"
    # 服务已经不在 (stop / uninstall): 等它回来是白等 60s, 立刻把审批还给本地 CLI。
    svc_registered || passthrough
    wait_for_daemon || bridge_down "daemon curl failed"
    continue  # RESUME_ID 有就带着 (卡还活着), 没有就是重发一张新卡
  fi

  DECISION=$(printf '%s' "$RESP" | jq -r '.decision // "ask"' 2>/dev/null) || bridge_down "bad daemon response"
  REASON=$(printf '%s' "$RESP" | jq -r '.reason // ""' 2>/dev/null)
  UPDATED=$(printf '%s' "$RESP" | jq -c '.updated_input // empty' 2>/dev/null)

  # daemon 正在重启: 卡还挂在 IM 上, 拿着它给的 req_id 等 daemon 回来续接。
  if [[ "$DECISION" == "retry" ]]; then
    RESUME_ID=$(printf '%s' "$RESP" | jq -r '.req_id // ""' 2>/dev/null)
    wait_for_exit
    wait_for_daemon || bridge_down "daemon did not come back"
    continue
  fi

  case "$DECISION" in
    allow) emit "allow" "$REASON" "$UPDATED" ;;
    deny|ask) emit "$DECISION" "$REASON" ;;
    # daemon 在, 但机器人断线没有审批人: 与 daemon 够不着同口径, 不答复交还 CLI。
    pass) passthrough ;;
    *) bridge_down "unknown decision: $DECISION" ;;
  esac
done
