#!/usr/bin/env bash
# corps Stop hook: CLI 要结束这一轮时问 daemon「唤醒它的 duty 交代了没有」(POST /room/stop-check)。
# daemon 回 {decision:"block", reason} → 原样输出, CLI 让模型同一轮接着去 chat_reply;
# 其余一切 (不是 corps 的会话 / daemon 连不上 / 回包坏了) → 零输出 exit 0, 照常结束。
# 这个 hook 只能催, 不能拦死: 每条 duty daemon 至多拦一次, CLI 自己也有 block 次数上限。
set -uo pipefail

pass() { exit 0; }
PAYLOAD=$(cat) || pass

# 归属闸门同 pre-tool-use.sh: 只管 corps 自己 spawn 的会话。
if [[ "${CORPS_MANAGED:-${AGENTTEAM_MANAGED:-${WEZARD_MANAGED:-}}}" != "1" ]]; then
  [[ -n "${TMUX_PANE:-}" ]] && command -v tmux >/dev/null 2>&1 || pass
  # 新旧 pane 标记任一为 1 即算 (daemon 两个都写)。
  [[ "$(tmux show-options -pqv -t "$TMUX_PANE" @corps_managed 2>/dev/null || true)" == "1" \
     || "$(tmux show-options -pqv -t "$TMUX_PANE" @corps_managed 2>/dev/null || true)" == "1" ]] || pass
fi
command -v jq >/dev/null 2>&1 || pass
command -v curl >/dev/null 2>&1 || pass

# 控制面 = daemon 的 unix socket (规则同 pre-tool-use.sh; 不再读旧的 CORPS_DAEMON_URL)。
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
URL="http://corps/room/stop-check"
BODY=$(jq -c --arg pane "${TMUX_PANE:-}" '{sessionId:(.session_id // ""), tmuxPane:$pane, stopHookActive:(.stop_hook_active // false)}' <<<"$PAYLOAD" 2>/dev/null) || pass
RESP=$(curl -sS --noproxy '*' --unix-socket "$SOCK" --max-time 5 -H 'content-type: application/json' -d "$BODY" "$URL" 2>/dev/null) || pass
# 只认形状完整的 block; 别的一律放行。
OUT=$(jq -ce 'select(.decision == "block" and (.reason | type) == "string" and (.reason | length) > 0) | {decision, reason}' <<<"$RESP" 2>/dev/null) || pass
printf '%s\n' "$OUT"
exit 0
