#!/usr/bin/env bash
# Install a resident wezard service. Auto-detects macOS (launchd) vs Linux (systemd --user).
#   install.sh [daemon|svr]   (default: daemon)
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
HOME_DIR="$HOME"

# 状态目录 (规则同 shared/home.ts): $AGENTTEAM_HOME → $WEZARD_HOME → ~/.agentteam。
# 先迁移再装: 只有 ~/.wezard 是真目录、~/.agentteam 不存在时 mv 过去并留 ~/.wezard 软链; 其余不动, 绝不删数据。
if [[ -n "${AGENTTEAM_HOME:-${WEZARD_HOME:-}}" ]]; then
  AT_HOME="${AGENTTEAM_HOME:-$WEZARD_HOME}"; AT_HOME="${AT_HOME/#\~/$HOME_DIR}"
else
  AT_HOME="$HOME_DIR/.agentteam"
  if [[ -d "$HOME_DIR/.wezard" && ! -L "$HOME_DIR/.wezard" && ! -e "$AT_HOME" && ! -L "$AT_HOME" ]]; then
    if mv "$HOME_DIR/.wezard" "$AT_HOME" 2>/dev/null; then
      if ln -s "$AT_HOME" "$HOME_DIR/.wezard" 2>/dev/null; then
        echo "[install] state dir migrated: ~/.wezard → ~/.agentteam (~/.wezard kept as a symlink)"
      else
        mv "$AT_HOME" "$HOME_DIR/.wezard" 2>/dev/null
        echo "[install] WARNING: could not symlink ~/.wezard — rolled back, keeping ~/.wezard" >&2
      fi
    else
      echo "[install] WARNING: could not move ~/.wezard to ~/.agentteam — keeping ~/.wezard" >&2
    fi
  fi
  # 迁移没成时 (或没有任何状态目录) 仍指向实际在用的那份; 全新机器落在 ~/.agentteam。
  [[ -e "$AT_HOME" || ! -d "$HOME_DIR/.wezard" ]] || AT_HOME="$HOME_DIR/.wezard"
fi

# 模板文件名与 Label / unit 同名 (com.agentteam.* / agentteam*.service); OLD_* 是升级前装过的旧名, 只用来先停用 / 清掉。
COMPONENT="${1:-daemon}"
case "$COMPONENT" in
  daemon) LABEL="com.agentteam.daemon"; UNIT="agentteam.service";     ENTRY="dist/daemon/index.js"
          OLD_LABEL="com.wezard.daemon"; OLD_UNIT="wezard.service";     TPL_PLIST="com.agentteam.daemon.plist.template"; TPL_UNIT="agentteam.service.template" ;;
  svr)    LABEL="com.agentteam.svr";    UNIT="agentteam-svr.service"; ENTRY="dist/svr/index.js"
          OLD_LABEL="com.wezard.svr";    OLD_UNIT="wezard-svr.service"; TPL_PLIST="com.agentteam.svr.plist.template";    TPL_UNIT="agentteam-svr.service.template" ;;
  *) echo "usage: install.sh [daemon|svr]"; exit 2 ;;
esac

[[ -x "$NODE" ]] || { echo "node not found in PATH"; exit 1; }

# Pre-flight: the PreToolUse hook (hooks/pre-tool-use.sh) requires jq to parse
# the tool-call payload. Without it the hook silently degrades to a local `ask`
# and approval cards never reach WeCom. Install it here on fresh boxes.
if ! command -v jq >/dev/null 2>&1; then
  echo "[install] jq not found — attempting to install..."
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update -y >/dev/null 2>&1; sudo apt-get install -y jq
  elif command -v yum >/dev/null 2>&1; then
    sudo yum install -y jq
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y jq
  elif command -v apk >/dev/null 2>&1; then
    sudo apk add jq
  elif command -v brew >/dev/null 2>&1; then
    brew install jq
  fi
  if command -v jq >/dev/null 2>&1; then
    echo "[install] jq installed: $(command -v jq)"
  else
    echo "[install] ERROR: could not install jq automatically." >&2
    echo "  Install it manually, then re-run install:" >&2
    echo "    Debian/Ubuntu: sudo apt-get install -y jq" >&2
    echo "    RHEL/CentOS:   sudo yum install -y jq" >&2
    echo "    Alpine:        sudo apk add jq" >&2
    echo "    macOS:         brew install jq" >&2
    exit 1
  fi
fi

# Build if missing
if [[ ! -f "$REPO/$ENTRY" ]]; then
  echo "[install] building..."
  (cd "$REPO" && npm install --silent && npx tsc -p tsconfig.json)
fi

mkdir -p "$AT_HOME"

OS="$(uname -s)"
case "$OS" in
  Darwin)
    LA_DIR="$HOME_DIR/Library/LaunchAgents"
    PLIST_DST="$LA_DIR/${LABEL}.plist"
    mkdir -p "$LA_DIR"
    DOMAIN="gui/$(id -u)"
    # 旧名 (com.wezard.*) 的 job 还在: 先停用并删掉它的 plist, 免得新旧两份抢同一个控制 socket。
    OLD_PLIST="$LA_DIR/${OLD_LABEL}.plist"
    if [[ -f "$OLD_PLIST" ]]; then
      launchctl bootout "$DOMAIN/$OLD_LABEL" 2>/dev/null || launchctl unload "$OLD_PLIST" 2>/dev/null || true
      rm -f "$OLD_PLIST"
      echo "[install] removed legacy launchd job $OLD_LABEL"
    fi
    sed \
      -e "s|__NODE__|$NODE|g" \
      -e "s|__REPO__|$REPO|g" \
      -e "s|__AT_HOME__|$AT_HOME|g" \
      -e "s|__HOME__|$HOME_DIR|g" \
      "$REPO/launchd/${TPL_PLIST}" > "$PLIST_DST"

    # Modern bootstrap/bootout API. Falls back to legacy load -w. load -w stderr
    # is unreliable on recent macOS (sporadic "Failed to connect to bus: No
    # medium found" / "Load failed: 5: I/O error" while the plist is in fact
    # registered). Trust `launchctl list` for verification, not $?.
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    # bootout returns synchronously but unload is async — bootstrapping too soon
    # races into "Bootstrap failed: 5: I/O error". Poll until it's truly gone.
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      launchctl list "$LABEL" >/dev/null 2>&1 || break
      sleep 0.2
    done
    launchctl bootstrap "$DOMAIN" "$PLIST_DST" 2>/dev/null \
      || launchctl load -w "$PLIST_DST" 2>/dev/null \
      || true
    launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true

    if launchctl list "$LABEL" >/dev/null 2>&1; then
      echo "[install] launchd loaded: $PLIST_DST"
    else
      echo "[install] launchctl load failed — plist at $PLIST_DST not registered" >&2
      exit 1
    fi
    ;;
  Linux)
    UNIT_DIR="$HOME_DIR/.config/systemd/user"
    mkdir -p "$UNIT_DIR"
    UNIT_DST="$UNIT_DIR/$UNIT"
    # 旧名 (wezard*.service) 的 unit 还在: 停用并删掉, 免得新旧两份抢同一个控制 socket。
    # (调用方通常已 graceful_stop; KillMode=process, 这里只停 node 进程, 不碰 tmux 里的 pane。)
    OLD_UNIT_DST="$UNIT_DIR/$OLD_UNIT"
    if [[ -f "$OLD_UNIT_DST" ]]; then
      systemctl --user disable --now "$OLD_UNIT" 2>/dev/null || true
      rm -f "$OLD_UNIT_DST"
      echo "[install] removed legacy systemd unit $OLD_UNIT"
    fi
    sed \
      -e "s|__NODE__|$NODE|g" \
      -e "s|__REPO__|$REPO|g" \
      -e "s|__AT_HOME__|$AT_HOME|g" \
      -e "s|__HOME__|$HOME_DIR|g" \
      "$REPO/systemd/${TPL_UNIT}" > "$UNIT_DST"
    systemctl --user daemon-reload
    systemctl --user enable --now "$UNIT"
    echo "[install] systemd unit enabled: $UNIT_DST"
    # 没有 linger 时 user manager 跟着最后一个登录会话走: ssh 一断, logind 就把
    # daemon / svr 一起停掉, 直到下次登录才回来 —— 机器人离线、定时任务整夜不放枪
    # (2026-11-21 02:18 → 08:41 实测)。Restart=always 救不了, 停它的是 systemd 本身。
    if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != "yes" ]; then
      if loginctl enable-linger "$(id -un)" 2>/dev/null || sudo -n loginctl enable-linger "$(id -un)" 2>/dev/null; then
        echo "[install] linger enabled: $COMPONENT survives logout"
      else
        echo "[install] WARNING: linger is off — $COMPONENT stops when your last login session ends." >&2
        echo "[install]          run: sudo loginctl enable-linger $(id -un)" >&2
      fi
    fi
    ;;
  *)
    echo "unsupported OS: $OS"; exit 1 ;;
esac

# 健康检查: daemon 的控制面是 unix socket, 交给 wezard.sh status 去解析路径并探测
# (路径规则只在它那一处)。不致命: 首次安装还没配 bot 凭证时 daemon 起不来是预期的。
if [[ "$COMPONENT" == "daemon" ]]; then
  up=0
  for _ in $(seq 1 30); do
    bash "$REPO/cli/wezard.sh" status >/dev/null 2>&1 && { up=1; break; }
    sleep 1
  done
  if (( up )); then echo "[install] daemon answering on its control socket"
  else echo "[install] WARNING: daemon not answering on its control socket yet — 'agentteam status' / 'agentteam logs'" >&2; fi
fi

echo "[install] $COMPONENT done. Logs at $AT_HOME/"
