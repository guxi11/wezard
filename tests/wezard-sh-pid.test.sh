#!/usr/bin/env bash
# verify_new_pid / wait_new_pid 的桩测试: 不碰真 daemon, 只抽 cli/wezard.sh 里这两个函数, 桩掉 daemon_pid / probe。
set -u
SRC="$(cd "$(dirname "$0")/.." && pwd)/cli/wezard.sh"
eval "$(awk '/^wait_new_pid\(\) \{/,/^}/' "$SRC")"
eval "$(awk '/^verify_new_pid\(\) \{/,/^}/' "$SRC")"
fail=0
check() { if [[ "$2" == "$3" ]]; then echo "ok   $1"; else echo "FAIL $1 (got '$2', want '$3')"; fail=1; fi; }
SECONDS_REAL=$SECONDS

# 1) pid 变了 + /status 应答 → 成功
daemon_pid() { echo 200; }; probe() { return 0; }
out="$(verify_new_pid reloaded 100 2>&1)"; rc=$?
check "changed rc" "$rc" 0; check "changed msg" "$out" "daemon: reloaded (pid 100 → 200)"

# 2) pid 没变但 /status 通 → 必须失败并明确报 FAILED (压缩 90s 上限: 用子 shell 重定义 SECONDS 起点)
daemon_pid() { echo 100; }; probe() { return 0; }
out="$( SECONDS=0; wait_new_pid() { return 1; }; verify_new_pid reloaded 100 2>&1 )"; rc=$?
check "same-pid rc" "$rc" 1
[[ "$out" == *"FAILED — pid still 100"* ]] && echo "ok   same-pid msg" || { echo "FAIL same-pid msg: $out"; fail=1; }

# 3) pid 没变且 /status 不通 → 失败, 报 not responding
probe() { return 1; }
out="$( wait_new_pid() { return 1; }; verify_new_pid restarted 100 2>&1 )"; rc=$?
check "down rc" "$rc" 1
[[ "$out" == *"not responding"* ]] && echo "ok   down msg" || { echo "FAIL down msg: $out"; fail=1; }

# 4) 真 wait_new_pid: pid 先不变、后变 → 成功 (桩 daemon_pid 第 3 次起返回新 pid)
cf="$(mktemp)"; echo 0 > "$cf"; daemon_pid() { local n=$(( $(cat "$cf") + 1 )); echo $n > "$cf"; (( n >= 3 )) && echo 300 || echo 100; }; probe() { return 0; }
wait_new_pid 100; check "wait flips" "$?" 0; rm -f "$cf"
# 5) 旧 pid 为空 → 只等 /status
daemon_pid() { echo; }; wait_new_pid ""; check "empty old" "$?" 0
exit $fail
