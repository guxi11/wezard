#!/usr/bin/env bash
# wezard CLI — talks to the local wezard daemon over its unix socket and toggles launchd/systemd.
set -uo pipefail

HOME_DIR="$HOME"
OS="$(uname -s)"

# ── 改名 wezard → agentteam: 状态目录 / 服务名 ───────────────────────────────
# home 目录: $AGENTTEAM_HOME → $WEZARD_HOME → ~/.agentteam (没迁成的老机器回落 ~/.wezard);
# 规则与 shared/home.ts 同一套。
resolve_home() {
  local h="${AGENTTEAM_HOME:-${WEZARD_HOME:-}}"
  if [[ -n "$h" ]]; then printf '%s' "${h/#\~/$HOME_DIR}"; return; fi
  if [[ -e "$HOME_DIR/.agentteam" || -L "$HOME_DIR/.agentteam" || ! -d "$HOME_DIR/.wezard" ]]; then printf '%s' "$HOME_DIR/.agentteam"
  else printf '%s' "$HOME_DIR/.wezard"; fi
}
# 只有 ~/.wezard 是真目录、~/.agentteam 不存在 (且没显式指定 home) 时: 原子 mv + 留软链
# ~/.wezard → ~/.agentteam (config 里的绝对路径 / task / 在跑 pane 的启动行 / 旧 hook 靠它继续可用)。
# 其余一律不动, 失败只打日志, 绝不删数据; 软链没建成就回滚 mv。同 shared/home.ts migrateHome。
migrate_home() {
  [[ -n "${AGENTTEAM_HOME:-}${WEZARD_HOME:-}" ]] && return 0
  local old="$HOME_DIR/.wezard" new="$HOME_DIR/.agentteam"
  [[ -d "$old" && ! -L "$old" && ! -e "$new" && ! -L "$new" ]] || return 0
  if ! mv "$old" "$new" 2>/dev/null; then echo "[agentteam] migrate ~/.wezard → ~/.agentteam failed — keeping ~/.wezard" >&2; return 0; fi
  if ln -s "$new" "$old" 2>/dev/null; then echo "[agentteam] state dir migrated: ~/.wezard → ~/.agentteam (~/.wezard kept as a symlink)" >&2
  else mv "$new" "$old" 2>/dev/null; echo "[agentteam] migrate: symlink failed, rolled back — keeping ~/.wezard" >&2; fi
  return 0
}
migrate_home
AT_HOME="$(resolve_home)"

# 服务名: 新装 com.agentteam.* / agentteam*.service; 升级后还没重装 (旧 unit 仍在, 新的不在) 就继续用旧名,
# 这样 reload / stop 在 install.sh 换名之前也照常工作。
LABEL="com.agentteam.daemon"; UNIT="agentteam.service"
case "$OS" in
  Darwin) [[ ! -f "$HOME_DIR/Library/LaunchAgents/$LABEL.plist" && -f "$HOME_DIR/Library/LaunchAgents/com.wezard.daemon.plist" ]] && LABEL="com.wezard.daemon" ;;
  Linux)  [[ ! -f "$HOME_DIR/.config/systemd/user/$UNIT" && -f "$HOME_DIR/.config/systemd/user/wezard.service" ]] && UNIT="wezard.service" ;;
esac

# 控制面 = daemon 的 unix socket (别的 uid 连不上)。路径规则同 shared/daemon-addr.ts:
# env AGENTTEAM_DAEMON_SOCK / WEZARD_DAEMON_SOCK → config daemon.socket → ${stateDir}/run/daemon.sock → <home>/state/run/daemon.sock。
# 读不到 daemon 时没法问 /status, 所以配置在这里按文本粗读 (只看 "daemon": {…} 块里的键)。
daemon_conf() {
  local f
  for f in "${AGENTTEAM_CONFIG:-${WEZARD_CONFIG:-}}" "$AT_HOME/config.jsonc" "$AT_HOME/config.json"; do
    [[ -n "$f" && -f "$f" ]] || continue
    sed -e 's|^[[:space:]]*//.*||' -e 's|[[:space:]]//.*$||' "$f" | awk -v k="$1" '
      /"daemon"[[:space:]]*:[[:space:]]*\{/ { on = 1 }
      on && match($0, "\"" k "\"[[:space:]]*:[[:space:]]*\"[^\"]*\"") {
        v = substr($0, RSTART, RLENGTH); sub(/^[^:]*:[[:space:]]*"/, "", v); sub(/"$/, "", v); print v; exit }
      on && /\}/ { exit }'
    return 0
  done
}
resolve_sock() {
  local v
  if [[ -n "${AGENTTEAM_DAEMON_SOCK:-${WEZARD_DAEMON_SOCK:-}}" ]]; then v="${AGENTTEAM_DAEMON_SOCK:-$WEZARD_DAEMON_SOCK}"
  else
    v="$(daemon_conf socket)"
    if [[ -z "$v" ]]; then
      v="$(daemon_conf stateDir)"; v="${v:-$AT_HOME/state}"; v="${v%/}/run/daemon.sock"
    fi
  fi
  printf '%s' "${v/#\~/$HOME_DIR}"
}
SOCK="$(resolve_sock)"

# Resolve symlinks so REPO_ROOT points at the real package dir even when this
# script is invoked via the npm-installed bin symlink (e.g. ~/.npm-global/bin/wezard).
# macOS ships BSD readlink without -f, so chase the chain by hand.
self="${BASH_SOURCE[0]}"
while [[ -L "$self" ]]; do
  d="$(cd -P "$(dirname "$self")" && pwd)"
  t="$(readlink "$self")"
  [[ "$t" != /* ]] && t="$d/$t"
  self="$t"
done
REPO_ROOT="$(cd -P "$(dirname "$self")/.." && pwd)"

# 改名前发过的全局包名: wezard 是原包, agentcorps / squadchat 是没人用的占位包 (都已 deprecate)。
# 它们与 corps-cli 提供同名 bin, `update` 要先卸掉它们; `__update-finish` 靠这份名单认旧目录。
LEGACY_PKGS="wezard agentcorps squadchat"

cmd="${1:-status}"
shift || true

usage() {
  cat <<'EOF'
wezard <subcommand>
  init                 interactive onboarding (write config, install daemon, claim default chat, run demo)
  status               daemon health + connection state
  reconnect            reconnect WeCom without restarting sessions or pending approvals
  start                load resident daemon (launchd/systemd)
  stop                 unload resident daemon
  restart              stop + start
  reload               quick: shutdown via the control socket (if up) + kickstart
  mirror-status        show current mirror attachment
  send <chat> <text>   proactive markdown message
  pending              list outstanding approval req_ids
  rooms list           archived (cold) rooms from <stateDir>/rooms-archive/index.json
  rooms archive [--run] [--limit N] [--idle-days D] [id…]
                       cold-room archive: dry-run by default (lists what would move); --run really archives
  rooms restore <id…>  restore archived rooms now (any by-id access restores them anyway)
  rooms gc [--run] [--min-idle-min N] [--human-wait-min N] [--max N] [--include-busy] [--room id…]
                       stale-duty 批量收账: 缺省 dry-run 只列候选; --run 才经 daemon 的写入口落 canceled
                       (silent, 不唤醒处理人)。判据见 shared/room-stale.ts: 空闲 ≥ 阈值、血缘无未关子件、
                       不属于活跃 plan、球不在人手里; 默认跳过正忙 (含停审批卡) 的 holder
  svr [args...]        run standalone detail relay (deploy on a host chat + cli both reach)
  logs [-f]            tail daemon log
  config-path            show resolved config path
  use [cli|wecom]        approval hook: 交给本地 CLI 自己弹框 / 交回企微审批卡 (无参 = 看当前)
  sync                   clean up wezard hook/MCP/env entries that older versions wrote into sync.targets
                         (hooks/MCP are injected per session now); codex targets still get their hooks.json handlers
  unsync                 sync --remove: leave no wezard registration in sync.targets (daemon stays)
  wx [list|bind [name]|unbind <n|name>]
                         WeChat ClawBot: list accounts / scan-to-bind a WeChat user as a chat (terminal QR; needs an approver's confirm card) / unbind
  skills [list|install|remove|pin|unpin|update] [name] [--force]
                         bundled skills (e.g. 企微文档套件): show / reinstall / opt out / take over
  audit [.name|slot]     token/cost breakdown for the current Claude session (main + subagents);
                         .name = that wizard's session (same as IM `/audit <.name>`); slot = the part after # in a target key (legacy)
  ext <enroll|ask|wait|inbox|ack|cancel|status|rotate>
                         outward-facing agent bridge (CoC): enroll (owner approves a card), ask a wizard, collect answers
  update                 npm i -g corps-cli@latest (removes the old wezard/agentcorps/squadchat global pkg) + repoint/restart daemon + sync (one command, see /wezard:update)
  uninstall              full teardown: stop daemon + unsync + plugin uninstall + remove daemon (run before `npm uninstall -g corps-cli`)
                         add `--purge` to also delete the state dir (~/.agentteam)
  version                print wezard version
  help
EOF
}

# 一律 --unix-socket: 控制面不再有 TCP 端口, 也就没有代理能插进 CLI 与 daemon 之间
# (--noproxy 保留, 不依赖 curl 对 unix socket 忽略代理这条细则)。
http_get() { curl -sS --noproxy '*' --unix-socket "$SOCK" --max-time 5 "http://wezard$1"; }
http_post() { curl -sS --noproxy '*' --unix-socket "$SOCK" --max-time 5 -X POST -H 'content-type: application/json' -d "${2:-{\}}" "http://wezard$1"; }

# Run a dist/ entry script, building first when we're sitting in a dev checkout.
# npm installs ship dist/ in the tarball, so a missing script there means a
# broken install — fail loudly instead of invoking tsc against no tsconfig.
exec_node() {
  local rel="$1"; shift
  local script="$REPO_ROOT/$rel"
  if [[ ! -f "$script" ]]; then
    if [[ -f "$REPO_ROOT/tsconfig.json" ]]; then
      echo "[agentteam] building..."
      (cd "$REPO_ROOT" && npm install --silent && npx tsc -p tsconfig.json) || { echo "build failed"; exit 1; }
    else
      echo "[agentteam] missing $script — try 'npm install -g corps-cli' to reinstall" >&2
      exit 1
    fi
  fi
  exec "$(command -v node)" "$script" "$@"
}

# Version straight from the package manifest — no jq dep, regex is enough.
# Optional arg: package dir (defaults to this script's REPO_ROOT).
pkg_version() {
  sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${1:-$REPO_ROOT}/package.json" | head -1
}

# One launchctl vocabulary, one readiness judge. Every lifecycle command
# (start/restart/reload) funnels through ensure_up so none can leave the job in
# a state another can't recover from. Success is judged by the invariant that
# matters — /status answers on the control socket — never by a launchctl exit code, which
# lies (un-bootstrapped domains, throttle, load/bootstrap semantics clash).
PLIST="$HOME_DIR/Library/LaunchAgents/${LABEL}.plist"

# Fast readiness probe — short per-call timeout so a bound-but-wedged /status
# (e.g. daemon blocked on WS init) fails the poll in ~1s, not the 5s http_get
# budget.
probe()     { curl -sS --noproxy '*' --unix-socket "$SOCK" --connect-timeout 1 --max-time 1 "http://wezard/status" >/dev/null 2>&1; }
# 按墙钟收口, 不按次数: socket 还没 bind 时 curl 立刻 connection-refused / ENOENT 返回,
# 30 次循环其实只等了 ~9s —— 而恢复几百个镜像绑定的 boot 要几十秒才 listen, 于是
# reload 明明成功却报 "not responding"。
wait_up()   { local end=$((SECONDS + 90)); while (( SECONDS < end )); do probe && return 0; sleep 0.3; done; return 1; }
wait_down() { local end=$((SECONDS + 30)); while (( SECONDS < end )); do probe || return 0; sleep 0.3; done; return 1; }

# Nohup fallback for Linux boxes with no systemd user session (containers, CI,
# minimal images where D-Bus is unreachable). Detached background node process,
# pidfile-tracked so svc_unregister can find it again. augmentedPath isn't
# needed here — the CLI itself already runs with the user's interactive PATH.
PIDFILE="$AT_HOME/daemon.pid"
DAEMON_ENTRY="$REPO_ROOT/dist/daemon/index.js"
nohup_start() {
  [[ -f "$DAEMON_ENTRY" ]] || { echo "[agentteam] missing $DAEMON_ENTRY — run 'npm run build'" >&2; return 1; }
  mkdir -p "$AT_HOME"
  # Unlike systemd, nohup hands the daemon the caller's env — and `reload` is
  # routinely run from inside a wizard's own tmux pane. A daemon carrying
  # $TMUX/$TMUX_PANE gets its `tmux new-session` refused as nested.
  env -u TMUX -u TMUX_PANE nohup "$(command -v node)" "$DAEMON_ENTRY" \
    >> "$AT_HOME/daemon.stdout.log" \
    2>> "$AT_HOME/daemon.stderr.log" &
  echo $! > "$PIDFILE"
}
nohup_stop() {
  [[ -f "$PIDFILE" ]] || return 0
  local pid; pid="$(cat "$PIDFILE" 2>/dev/null)"
  # 只对确认是 wezard daemon 的 pid 发 SIGTERM (pidfile 可能陈旧、pid 被复用), 然后等它自己退;
  # 不升级成 kill -9 —— 带绑定的 pane 由 daemon 自己的退出路径处理, 强杀会丢恢复状态。
  if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q 'dist/daemon/index.js'; then
    kill "$pid" 2>/dev/null || true
    local end=$((SECONDS + 15))
    while (( SECONDS < end )) && kill -0 "$pid" 2>/dev/null; do sleep 0.3; done
    kill -0 "$pid" 2>/dev/null && echo "[agentteam] daemon pid $pid still alive after SIGTERM — not force-killing; pidfile kept" >&2 && return 0
  fi
  rm -f "$PIDFILE"
}
# True when a usable systemd --user session is reachable. `systemctl --user`
# returns "Failed to get D-Bus connection" (exit≠0) in containers; probing it
# once lets every lifecycle command pick systemd-vs-nohup consistently.
have_systemd_user() { command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; }

# idempotent converge-to-running: kick if already bootstrapped, else bootstrap,
# else legacy load — then assert it actually bound.
ensure_up() {
  case "$OS" in
    Darwin)
      launchctl kickstart -k "gui/$(id -u)/${LABEL}" 2>/dev/null \
        || launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null \
        || launchctl load -w "$PLIST" 2>/dev/null || true ;;
    Linux)
      # Prefer systemd when it's actually there; otherwise fall back to a
      # detached node process. reload/restart already ran graceful_stop, but a
      # stale nohup pid may still be around — clear it before relaunching.
      if have_systemd_user; then
        systemctl --user restart "$UNIT" 2>/dev/null || { echo "[agentteam] systemctl --user restart failed" >&2; return 1; }
      else
        echo "[agentteam] no systemd user session (container?) — starting daemon via nohup" >&2
        nohup_stop
        nohup_start || return 1
      fi ;;
  esac
  wait_up
}
# Guaranteed teardown: drive shutdown through POST /shutdown on the control socket,
# which hard-exits (setTimeout process.exit) regardless of in-flight connections.
# NEVER SIGTERM a live daemon via bootout — its SIGTERM handler awaits
# http.close(), which blocks forever on a hung long-poll, wedging launchctl.
# socket 不在 = 没有新版 daemon 在听 (已停了, 或还是升级前听 TCP 的旧版): 这里**什么也不发** ——
# 尤其绝不向 TCP 17890 发 /shutdown, 那可能是同机别的用户的旧 daemon; 旧版由
# ensure_up 里的 systemctl restart / launchctl kickstart -k 换掉 (那一次不 drain,
# 挂着的审批 hook 会等新 daemon 回来重新推卡)。
graceful_stop() { [[ -S "$SOCK" ]] || return 0; http_post /shutdown >/dev/null 2>&1 || true; wait_down; }
# 当前 daemon 的 pid (取不到 = 空)。/status 不带 pid, 一律问 service manager:
# launchd `print` 的 pid 行 / systemd MainPID / nohup 的 pidfile。reload 靠它证明进程真的换了。
daemon_pid() {
  local p=""
  case "$OS" in
    Darwin) p="$(launchctl print "gui/$(id -u)/${LABEL}" 2>/dev/null | sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\).*/\1/p' | head -1)" ;;
    Linux)
      if have_systemd_user; then p="$(systemctl --user show "$UNIT" -p MainPID --value 2>/dev/null)"
      else p="$(cat "$PIDFILE" 2>/dev/null)"; fi ;;
  esac
  [[ "$p" =~ ^[1-9][0-9]*$ ]] && echo "$p"
  return 0
}
# 等到 pid 不是 $1 且 /status 应答 (上限 90s, 与 wait_up 同); $1 空 = 没旧 pid 可比, 只等 /status。
wait_new_pid() {
  local old="$1" end=$((SECONDS + 90)) cur
  while (( SECONDS < end )); do
    cur="$(daemon_pid)"
    if [[ -z "$old" || ( -n "$cur" && "$cur" != "$old" ) ]] && probe; then NEW_PID="$cur"; return 0; fi
    sleep 0.3
  done
  return 1
}
# 核对「pid 真换了」并报告: $1=动作名 $2=旧 pid。换了 → 0; 没换 / 没起来 → 明确报错 1, 绝不报成功。
# reload / restart / update(dev 路径) 共用, 判据只有这一处。
verify_new_pid() {
  local what="$1" old="$2"
  NEW_PID=""
  if wait_new_pid "$old"; then
    echo "daemon: ${what} (pid ${old:-?} → ${NEW_PID:-?})"
    return 0
  fi
  if probe; then
    echo "daemon: ${what} FAILED — pid still ${old} (old process did not exit); /shutdown and service restart did not replace it. Try 'wezard logs', then 'wezard stop' && 'wezard start'." >&2
  else
    echo "daemon: ${what} issued but /status not responding (old pid ${old:-?}) — 'wezard logs'" >&2
  fi
  return 1
}
# Remove the job from the domain (so RunAtLoad won't respawn it). Process is
# already dead from graceful_stop, so bootout is instant — nothing to kill.
svc_unregister() {
  case "$OS" in
    Darwin) launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null \
              || launchctl unload "$PLIST" 2>/dev/null || true ;;
    Linux)
      if have_systemd_user; then systemctl --user stop "$UNIT" 2>/dev/null || true
      else nohup_stop; fi ;;
  esac
}

case "$cmd" in
  init)    exec_node dist/cli/init.js "$@" ;;
  wx)      exec_node dist/cli/wx.js "$@" ;;
  skills)  exec_node dist/cli/skills.js "$@" ;;
  status)
    if out=$(http_get /status 2>/dev/null); then
      echo "$out" | jq . 2>/dev/null || echo "$out"
      exit 0
    fi
    # /status unreachable — distinguish "not loaded" from the silent-death case:
    # launchd shows the job loaded but it never bound the port (crash-loop /
    # bad config). Surface that instead of a flat "down".
    echo "daemon: down (socket $SOCK)"
    if [[ "$OS" == "Darwin" ]] && ex=$(launchctl print "gui/$(id -u)/${LABEL}" 2>/dev/null | sed -n 's/.*last exit code = \([0-9-]*\).*/\1/p'); then
      [[ -n "$ex" && "$ex" != "0" ]] \
        && echo "  ↳ launchd job loaded but last exit code = $ex — crash-looping. 'wezard logs' to see why." >&2
    fi
    exit 1
    ;;
  start)   ensure_up && echo "daemon: started"   || { echo "daemon: start failed — 'wezard logs'" >&2; exit 1; } ;;
  reconnect)
    http_post /reconnect || exit 1
    echo
    ;;
  stop)    graceful_stop >/dev/null 2>&1 || true; svc_unregister; echo "daemon: stopped" ;;
  restart)
    # stop 之后 service manager 已无 pid, 所以旧 pid 必须在 stop 之前取。
    old_pid="$(daemon_pid)"
    graceful_stop >/dev/null 2>&1 || true; svc_unregister
    ensure_up >/dev/null 2>&1 || true
    verify_new_pid restarted "$old_pid" || exit 1
    ;;
  reload)
    # KeepAlive.SuccessfulExit=false, so /shutdown alone won't respawn. Graceful
    # stop WAITS for the control socket to go away (else the respawn finds a live
    # listener and exits 1 into ThrottleInterval), then converge via the shared primitive.
    # 成功的判据是「pid 换了 + /status 应答」: 事件循环被堵时 /shutdown 会撞 5s 超时, 旧进程
    # 仍活着, 光看 /status 通会把没重启当成 reloaded。
    old_pid="$(daemon_pid)"
    if [[ -S "$SOCK" ]] && ! http_post /shutdown >/dev/null 2>&1; then
      echo "[agentteam] /shutdown failed (timeout? daemon event loop may be blocked) — falling back to the service manager restart" >&2
    fi
    wait_down >/dev/null 2>&1 || true
    ensure_up >/dev/null 2>&1 || true
    verify_new_pid reloaded "$old_pid" || exit 1
    ;;
  send)
    chat="${1:-}"; shift || true
    text="${*:-}"
    if [[ -z "$chat" || -z "$text" ]]; then
      echo "usage: wezard send <chat> <text>"; exit 1
    fi
    body=$(jq -nc --arg c "$chat" --arg t "$text" '{chat:$c,text:$t}')
    http_post /message "$body"
    ;;
  pending) http_get /pending | jq . 2>/dev/null || http_get /pending ;;
  rooms)
    # 归档管理走控制 socket 的口令路由 (POST /rooms/*), 口令现读 <home>/daemon-token。
    tok="$(cat "$AT_HOME/daemon-token" 2>/dev/null || true)"
    rooms_req() { curl -sS --noproxy '*' --unix-socket "$SOCK" --max-time 300 -H "x-wezard-token: $tok" -H 'content-type: application/json' "$@"; }
    sub="${1:-list}"; shift || true
    case "$sub" in
      list) rooms_req "http://wezard/rooms/archive" | (jq . 2>/dev/null || cat) ;;
      archive)
        run=false; limit=null; idle=null; ids=()
        while [[ $# -gt 0 ]]; do
          case "$1" in
            --run) run=true ;;
            --limit) limit="${2:?--limit N}"; shift ;;
            --idle-days) idle="${2:?--idle-days D}"; shift ;;
            *) ids+=("$1") ;;
          esac; shift
        done
        body=$(jq -nc --argjson run "$run" --argjson limit "$limit" --argjson idle "$idle" '$ARGS.positional as $ids | {dryRun: ($run|not)} + (if $limit then {limit:$limit} else {} end) + (if $idle != null then {idleDays:$idle} else {} end) + (if ($ids|length) > 0 then {ids:$ids} else {} end)' --args ${ids[@]+"${ids[@]}"})
        rooms_req -X POST -d "$body" "http://wezard/rooms/archive" | (jq . 2>/dev/null || cat) ;;
      restore)
        [[ $# -gt 0 ]] || { echo "usage: wezard rooms restore <id…>"; exit 1; }
        body=$(jq -nc '{ids: $ARGS.positional}' --args "$@")
        rooms_req -X POST -d "$body" "http://wezard/rooms/restore" | (jq . 2>/dev/null || cat) ;;
      gc)
        run=false; minidle=null; humanwait=null; maxn=null; busy=false; ids=()
        while [[ $# -gt 0 ]]; do
          case "$1" in
            --run) run=true ;;
            --min-idle-min) minidle="${2:?--min-idle-min N}"; shift ;;
            --human-wait-min) humanwait="${2:?--human-wait-min N}"; shift ;;
            --max) maxn="${2:?--max N}"; shift ;;
            --include-busy) busy=true ;;
            *) ids+=("$1") ;;
          esac; shift
        done
        dry=true; [[ "$run" == true ]] && dry=false
        body=$(jq -nc --argjson dry "$dry" --argjson busy "$busy" --argjson max "$maxn" --argjson mi "$minidle" --argjson hw "$humanwait" '
          $ARGS.positional as $ids
          | {dryRun: $dry, includeBusy: $busy}
            + (if $max != null then {maxPerRun: $max} else {} end)
            + (if $mi != null then {minIdleMin: $mi} else {} end)
            + (if $hw != null then {humanWaitMin: $hw} else {} end)
            + (if ($ids | length) > 0 then {ids: $ids} else {} end)' --args ${ids[@]+"${ids[@]}"})
        rooms_req -X POST -d "$body" "http://wezard/rooms/stale-gc" | (jq . 2>/dev/null || cat) ;;
      *) echo "usage: wezard rooms list | archive [--run] [--limit N] [--idle-days D] [id…] | restore <id…> | gc [--run] [--min-idle-min N] [--human-wait-min N] [--max N] [--include-busy] [--room id…]"; exit 1 ;;
    esac
    ;;
  svr)
    NODE_BIN="$(command -v node)"
    SCRIPT="$REPO_ROOT/dist/svr/index.js"
    [[ -f "$SCRIPT" ]] || { echo "build first: npm run build"; exit 1; }
    exec "$NODE_BIN" "$SCRIPT" "$@"
    ;;
  logs)
    log_path=$(http_get /status 2>/dev/null | jq -r '.logFile // empty' 2>/dev/null || true)
    log_path="${log_path:-$AT_HOME/daemon.log}"
    # On the nohup fallback path there's no daemon.log — stdout/stderr go to
    # separate files. Prefer whichever actually exists so `logs` isn't empty.
    if [[ ! -f "$log_path" && -f "$AT_HOME/daemon.stderr.log" ]]; then
      log_path="$AT_HOME/daemon.stderr.log"
    fi
    if [[ ! -f "$log_path" ]]; then
      echo "[agentteam] daemon has never started — no log file at $log_path" >&2
      echo "[agentteam] start it with 'wezard start' (or 'wezard reload')" >&2
      exit 1
    fi
    # -F (按名字跟): daemon.log 超过 daemon.logMaxMb 会轮转, -f 会一直盯着已被改名的旧文件。
    if [[ "${1:-}" == "-f" ]]; then tail -F "$log_path"; else tail -n 100 "$log_path"; fi
    ;;
  config-path) http_get /status | jq -r '.sourcePath // empty' ;;
  update)
    # npm i -g REPLACES the package tree this script may currently be running
    # from (plugin cache copy / dev checkout), so: install first, then re-exec
    # the FRESH npm copy (__update-finish) for every post-install step.
    command -v npm >/dev/null 2>&1 || { echo "[agentteam] npm not on PATH" >&2; exit 1; }
    PKG="corps-cli"
    LATEST="$(npm view "$PKG" version 2>/dev/null || true)"
    [[ -n "$LATEST" ]] || { echo "[agentteam] cannot resolve npm latest ('npm view $PKG version' failed)" >&2; exit 1; }
    NPM_ROOT="$(npm root -g 2>/dev/null)"
    NPM_PKG="$NPM_ROOT/$PKG"
    # Judge "already latest" by the GLOBAL copy — the thing being updated. The
    # invoking copy may be a dev checkout ahead of npm; its version says
    # nothing about the global install and must not gate (or downgrade) it.
    GLOBAL_VER="none"
    [[ -f "$NPM_PKG/package.json" ]] && GLOBAL_VER="$(pkg_version "$NPM_PKG")"
    # Pre-rename global packages (wezard, and the unused placeholders agentcorps /
    # squadchat) ship the SAME bins (agentteam / wezard…) as corps-cli, so
    # `npm i -g corps-cli` next to one dies with EEXIST. Their presence alone
    # means "needs update", whatever corps-cli's own version says.
    LEGACY=""
    for n in $LEGACY_PKGS; do
      [[ -f "$NPM_ROOT/$n/package.json" ]] && LEGACY="$LEGACY $n"
    done
    LEGACY="${LEGACY# }"
    if [[ -z "$LEGACY" && "$GLOBAL_VER" == "$LATEST" ]]; then
      echo "[agentteam] already latest ($LATEST)"
      exit 0
    fi
    # What to put back if the install fails after the uninstall (read NOW —
    # the dirs are gone afterwards): corps-cli's own version, else the first legacy pkg.
    FROM_LABEL="$GLOBAL_VER"; BACK_SPEC=""
    if [[ "$GLOBAL_VER" != "none" ]]; then BACK_SPEC="$PKG@$GLOBAL_VER"
    elif [[ -n "$LEGACY" ]]; then
      first="${LEGACY%% *}"; BACK_SPEC="$first@$(pkg_version "$NPM_ROOT/$first")"; FROM_LABEL="$BACK_SPEC"
    fi
    if [[ -n "$LEGACY" ]]; then
      # Remove first, install second — NOT `npm i -g --force` then uninstall:
      # npm's uninstall unlinks the bin names the removed package declared, and
      # those names now point at corps-cli, so the new install would end up with
      # no `agentteam` / `wezard` on PATH at all (verified against npm 10).
      # This is safe for the running script: bash has already parsed this whole
      # `case` arm, and an unlinked file stays readable through its open fd; we
      # only ever `exec` the NEW copy afterwards. corps-cli itself goes in the
      # same uninstall when present, so the reinstall starts from a clean slate
      # and re-creates the bin links (a same-version reinstall may skip them).
      # Window of exposure: hooks/daemon files vanish until the install ends
      # (seconds); if the install fails we put the primary previous package back.
      RM_PKGS="$LEGACY"
      [[ "$GLOBAL_VER" != "none" ]] && RM_PKGS="$PKG $RM_PKGS"
      echo "[agentteam] old global package(s) found ($LEGACY) — they share bin names with $PKG; removing: npm uninstall -g $RM_PKGS"
      # shellcheck disable=SC2086
      npm uninstall -g $RM_PKGS \
        || { echo "[agentteam] npm uninstall -g $RM_PKGS failed — nothing was installed; fix it by hand and rerun 'wezard update'" >&2; exit 1; }
    fi
    # Install the version we just RESOLVED, online — never the bare `latest`
    # tag off npm's cached metadata. `npm view` forces a network read
    # (preferOnline) but `npm install` does not, and a packument is cacheable
    # for 5 minutes: right after a release the install could still resolve the
    # previous version's tag entry and die on a tarball 404 for a version
    # nobody asked for, while the line above happily printed the new one.
    echo "[agentteam] global $FROM_LABEL → $LATEST: npm i -g $PKG@$LATEST ..."
    if ! npm i -g "$PKG@$LATEST" --prefer-online --no-audit --no-fund; then
      echo "[agentteam] npm install failed ($LATEST) — if it was just published the registry may still be propagating, rerun 'wezard update'" >&2
      if [[ -n "$LEGACY" ]]; then
        # Best effort: bring back ONE previous package (corps-cli > wezard > …) so
        # the machine isn't left without any install; the others share its bins.
        echo "[agentteam] restoring previous install: npm i -g $BACK_SPEC" >&2
        npm i -g "$BACK_SPEC" --no-audit --no-fund >/dev/null 2>&1 \
          || echo "[agentteam] restore failed — run 'npm i -g $PKG' by hand" >&2
      fi
      exit 1
    fi
    [[ -f "$NPM_PKG/cli/wezard.sh" ]] \
      || { echo "[agentteam] $NPM_PKG/cli/wezard.sh missing after install" >&2; exit 1; }
    # postinstall (run by npm above) refreshed the Claude plugin marketplace
    # copy — hook/MCP/commands in ~/.claude/plugins are already on the new tag.
    grep -qE '^[[:space:]]*__update-finish\)' "$NPM_PKG/cli/wezard.sh" \
      || { echo "[agentteam] installed copy missing __update-finish" >&2; exit 1; }
    exec bash "$NPM_PKG/cli/wezard.sh" __update-finish "$FROM_LABEL"
    ;;
  __update-finish)
    # Internal tail of `update` — always runs from the freshly installed npm
    # copy, so REPO_ROOT is the new-code npm global dir.
    OLD_VER="${1:-none}"
    NEW_VER="$(pkg_version)"
    echo "[agentteam] installed $OLD_VER → $NEW_VER (npm global: $REPO_ROOT)"

    # Where launchd/systemd actually runs the daemon from. Three cases:
    #   missing      → daemon never installed here
    #   dev checkout → daemon deliberately runs from source (.git/tsconfig) —
    #                  npm update doesn't touch it; reload only, skip sync too
    #                  (a dev setup's sync targets must keep pointing at the
    #                  dev repo, not the npm copy)
    #   legacy pkg   → <prefix>/lib/node_modules/{wezard,agentcorps,squadchat}
    #                  (pre-rename npm name; `update` just uninstalled it) → repoint
    #   other path   → stale npm prefix (e.g. nvm node switch) → repoint via
    #                  install.sh; same path → plist regen + restart
    daemon_home() {
      case "$OS" in
        Darwin) [[ -f "$PLIST" ]] && sed -n 's|.*<string>\(.*\)/dist/daemon/index.js</string>.*|\1|p' "$PLIST" | head -1 ;;
        Linux)  local u="$HOME_DIR/.config/systemd/user/$UNIT"
                [[ -f "$u" ]] && sed -n 's|^WorkingDirectory=||p' "$u" | head -1 ;;
      esac
    }
    is_dev_checkout() { [[ -d "$1/.git" || -f "$1/tsconfig.json" ]]; }
    # A global-package dir of a pre-rename name. Judged by path shape, not existence:
    # the dir is already gone by now, and must never be mistaken for a dev checkout.
    is_legacy_pkg_dir() {
      local n; for n in $LEGACY_PKGS; do [[ "$1" == */node_modules/"$n" ]] && return 0; done; return 1
    }
    svr_registered() {
      case "$OS" in
        Darwin) [[ -f "$HOME_DIR/Library/LaunchAgents/com.agentteam.svr.plist" || -f "$HOME_DIR/Library/LaunchAgents/com.wezard.svr.plist" ]] ;;
        Linux)  [[ -f "$HOME_DIR/.config/systemd/user/agentteam-svr.service" || -f "$HOME_DIR/.config/systemd/user/wezard-svr.service" ]] ;;
      esac
    }

    HOME_NOW="$(daemon_home)"
    if [[ -z "$HOME_NOW" ]]; then
      echo "[agentteam] daemon not installed — skipping daemon restart ('wezard init' to install)"
    elif ! is_legacy_pkg_dir "$HOME_NOW" && is_dev_checkout "$HOME_NOW"; then
      echo "[agentteam] daemon runs from source ($HOME_NOW) — npm update doesn't touch it; reloading as-is"
      old_pid="$(daemon_pid)"
      graceful_stop >/dev/null 2>&1 || true
      ensure_up >/dev/null 2>&1 || true
      verify_new_pid reloaded "$old_pid" || { echo "[agentteam] daemon reload failed — 'wezard logs'" >&2; exit 1; }
      echo "[agentteam] dev install detected — skipped sync (targets stay pointed at $HOME_NOW)"
      echo "[agentteam] update done."
      exit 0
    else
      if is_legacy_pkg_dir "$HOME_NOW"; then
        echo "[agentteam] daemon still points at the pre-rename package ($HOME_NOW) — repointing to $REPO_ROOT via install.sh"
      elif [[ "$HOME_NOW" != "$REPO_ROOT" ]]; then
        echo "[agentteam] daemon points at a stale install ($HOME_NOW) — repointing via install.sh"
      fi
      # NEVER bootout a live daemon: its SIGTERM handler awaits http.close(),
      # which blocks forever on a hung long-poll and wedges launchctl. Die via
      # HTTP first so install.sh's bootout finds a corpse, instant and clean.
      old_pid="$(daemon_pid)"
      graceful_stop >/dev/null 2>&1 || true
      bash "$REPO_ROOT/scripts/install.sh" daemon || { echo "[agentteam] install.sh daemon failed" >&2; exit 1; }
      svr_registered && { bash "$REPO_ROOT/scripts/install.sh" svr || echo "[agentteam] install.sh svr failed" >&2; }
      verify_new_pid "updated to $NEW_VER" "$old_pid" || echo "[agentteam] daemon not replaced — update finished but the old process may still be running" >&2
    fi

    # Refresh hook/MCP/env entries in sync.targets. The codebuddy hook is an
    # ABSOLUTE path into this package — mandatory rewrite when the npm prefix
    # moved; idempotent no-op otherwise.
    if [[ -f "$REPO_ROOT/dist/cli/sync.js" ]]; then
      "$(command -v node)" "$REPO_ROOT/dist/cli/sync.js" \
        || echo "[agentteam] sync failed — run 'wezard sync' manually" >&2
    fi
    # Claude's `wezard-local` marketplace is a DIRECTORY source (an absolute path
    # into the package, see init.ts) — if it still names a pre-rename dir, the
    # plugin's commands/* can no longer refresh. Hint only: re-adding a marketplace
    # under the same name is the claude CLI's call, not something to automate blind.
    for d in "$HOME_DIR/.claude" "$HOME_DIR/.claude-internal"; do
      for n in $LEGACY_PKGS; do
        grep -qs "/node_modules/$n\"" "$d/plugins/known_marketplaces.json" && {
          echo "[agentteam] $d: marketplace wezard-local still points at the old package dir — run 'wezard init' (re-registers it) or: claude plugin marketplace remove wezard-local && claude plugin marketplace add $REPO_ROOT && claude plugin install wezard@wezard-local --scope user" >&2
          break; }
      done
    done
    echo "[agentteam] update done. Hook code refreshes per tool call; restart running sessions to pick up the new MCP server & commands."
    ;;
  uninstall)
    # Order matters: stop the daemon FIRST so it can't rewrite settings/lock
    # files mid-teardown; then strip MCP/env from agent settings; then remove
    # the plist/unit + Claude plugin registration. State at ~/.agentteam is
    # preserved unless `--purge` is given.
    purge=0
    [[ "${1:-}" == "--purge" ]] && purge=1
    graceful_stop >/dev/null 2>&1 || true
    NODE_BIN="$(command -v node)"
    SYNC_SCRIPT="$REPO_ROOT/dist/cli/sync.js"
    [[ -f "$SYNC_SCRIPT" ]] && "$NODE_BIN" "$SYNC_SCRIPT" --remove || true
    bash "$REPO_ROOT/scripts/uninstall.sh"
    rm -f "$AT_HOME/sync.lock.json"
    if (( purge )); then
      # 状态目录 + 迁移时留下的 ~/.wezard 软链 (只删链本身); 路径异常 (空 / $HOME / /) 一律不动。
      if [[ -n "$AT_HOME" && "$AT_HOME" != "/" && "$AT_HOME" != "$HOME_DIR" ]]; then
        rm -rf "$AT_HOME"
        [[ -L "$HOME_DIR/.wezard" ]] && rm -f "$HOME_DIR/.wezard"
        echo "[agentteam] state purged ($AT_HOME removed)"
      else
        echo "[agentteam] refusing to purge suspicious state dir '$AT_HOME'" >&2
      fi
    else
      echo "[agentteam] cleaned. state kept at $AT_HOME — remove with 'wezard uninstall --purge' or 'rm -rf $AT_HOME'"
    fi
    echo "[agentteam] safe to 'npm uninstall -g corps-cli' now"
    ;;
  mirror-status)
    http_get /mirror/status | jq . 2>/dev/null || http_get /mirror/status
    ;;
  use)
    NODE_BIN="$(command -v node)"
    SCRIPT="$REPO_ROOT/dist/cli/hook-mode.js"
    [[ -f "$SCRIPT" ]] || { echo "build first: npm run build"; exit 1; }
    exec "$NODE_BIN" "$SCRIPT" "$@"
    ;;
  sync)
    NODE_BIN="$(command -v node)"
    SCRIPT="$REPO_ROOT/dist/cli/sync.js"
    [[ -f "$SCRIPT" ]] || { echo "build first: npm run build"; exit 1; }
    exec "$NODE_BIN" "$SCRIPT" "$@"
    ;;
  unsync)
    NODE_BIN="$(command -v node)"
    SCRIPT="$REPO_ROOT/dist/cli/sync.js"
    [[ -f "$SCRIPT" ]] || { echo "build first: npm run build"; exit 1; }
    exec "$NODE_BIN" "$SCRIPT" --remove "$@"
    ;;
  audit)
    NODE_BIN="$(command -v node)"
    SCRIPT="$REPO_ROOT/dist/cli/audit.js"
    [[ -f "$SCRIPT" ]] || { echo "build first: npm run build"; exit 1; }
    exec "$NODE_BIN" "$SCRIPT" "$@"
    ;;
  ext)
    NODE_BIN="$(command -v node)"
    SCRIPT="$REPO_ROOT/dist/cli/ext.js"
    [[ -f "$SCRIPT" ]] || { echo "build first: npm run build"; exit 1; }
    exec "$NODE_BIN" "$SCRIPT" "$@"
    ;;
  help|-h|--help) usage ;;
  version|-v|--version)
    [[ -f "$REPO_ROOT/package.json" ]] || { echo "package.json not found at $REPO_ROOT/package.json" >&2; exit 1; }
    pkg_version
    ;;
  *) echo "unknown subcommand: $cmd"; usage; exit 2 ;;
esac
