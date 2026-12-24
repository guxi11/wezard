// 单元测试: respawn 熔断 + 旧 shell pane 回收 — 运行: npx tsx tests/spawn-breaker.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { PANE_MARK_FORMAT } from "../shared/brand-ids.js";
import { ConfigSchema } from "../shared/config.js";
import { createSpawnBreaker, judge } from "../daemon/spawn-breaker.js";

const L = { maxAttempts: 3, windowMs: 600_000 };

// judge: 窗口内未满放行, 满了拦并给出最老一次滑出的时刻; 过期的不算; 0 = 关。
assert.deepEqual(judge([], 0, L), { allow: true });
assert.deepEqual(judge([0, 1000], 2000, L), { allow: true });
assert.deepEqual(judge([0, 1000, 2000], 3000, L), { allow: false, retryAt: 600_000, attempts: 3 });
assert.deepEqual(judge([0, 1000, 2000], 600_001, L), { allow: true }, "oldest slid out of the window");
assert.deepEqual(judge([0, 1, 2, 3, 4], 5, { ...L, maxAttempts: 0 }), { allow: true }, "0 disables");

// 带状态外壳: 放行即记账; 拦下后只有第一次 first=true; 滑出后放行并重新开始计数; key 互不影响。
let limits = L;
const b = createSpawnBreaker(() => limits);
for (let i = 0; i < 3; i++) assert.equal(b.gate("a", i * 1000).allow, true);
const first = b.gate("a", 4000);
assert.equal(first.allow, false);
assert.equal(!first.allow && first.first, true, "first block is announced");
const again = b.gate("a", 5000);
assert.equal(!again.allow && again.first, false, "later blocks stay silent");
assert.equal(b.gate("other", 5000).allow, true, "keys are independent");
assert.equal(b.gate("a", 601_000).allow, true, "window slid");
b.gate("a", 602_000); b.gate("a", 603_000);
const reopened = b.gate("a", 604_000);
assert.equal(!reopened.allow && reopened.first, true, "a new closure is announced again");
b.reset("a");
assert.equal(b.gate("a", 605_000).allow, true, "reset forgets history (/new)");
limits = { ...L, maxAttempts: 0 }; // 热改: 关掉后立即放行
for (let i = 0; i < 10; i++) assert.equal(b.gate("c", i).allow, true);

// 配置默认值。
const g = ConfigSchema.parse({ bot: { botId: "b", secret: "s" } }).wrc.spawnGuard;
assert.deepEqual(g, { maxRespawns: 4, windowMin: 10, hardMaxPanes: 120 });

// retireShellPane (vm: 从 mirror-bridge 源码切出来): 只收带 @agentteam_managed (或旧 @wezard_managed) 且前台是 shell 的。
const src = readFileSync(new URL("../daemon/mirror-bridge.ts", import.meta.url), "utf8");
const at = src.indexOf("const retireShellPane = async");
const code = ts.transpileModule(src.slice(at, src.indexOf("// Recover only an exact SessionStart", at)) + "\nreturn retireShellPane;", {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const run = async (display: { ok: boolean; stdout: string }): Promise<string[][]> => {
  const calls: string[][] = [];
  const runTmux = async (argv: string[]) => { calls.push(argv); return argv[0] === "display-message" ? display : { ok: true, stdout: "" }; };
  await new Function("runTmux", "SHELL_RE", "PANE_MARK_FORMAT", code)(runTmux, /^-?(zsh|bash|sh|fish|dash|ksh|tcsh|csh)$/, PANE_MARK_FORMAT)("%7");
  return calls.filter((c) => c[0] === "kill-pane");
};
assert.equal((await run({ ok: true, stdout: "1\tzsh\n" })).length, 1, "managed + shell → killed");
assert.equal((await run({ ok: true, stdout: "\tzsh\n" })).length, 0, "user's own pane is left alone");
assert.equal((await run({ ok: true, stdout: "1\tclaude\n" })).length, 0, "something is running again → left alone");
assert.equal((await run({ ok: false, stdout: "" })).length, 0, "tmux can't say → left alone");

// 接线: 两个 respawn 点都先过熔断、成功后都收旧壳; 失败的 spawn 不补暖 shell; pane 总数闸在建 pane 之前。
assert.equal(src.match(/respawnRefusal\(a\)/g)?.length, 2, "both respawn sites are gated");
assert.equal(src.match(/void retireShellPane\(deadPane\)/g)?.length, 2, "both respawn sites retire the old shell");
const spawnSrc = readFileSync(new URL("../daemon/spawn-tmux.ts", import.meta.url), "utf8");
assert.ok(spawnSrc.includes("if (result.ok && warmEnabled()"), "no prewarm after a failed spawn");
assert.ok(spawnSrc.indexOf("hardMaxPanes") < spawnSrc.indexOf("let created = await create();"), "pane cap checked before create");

console.log("spawn-breaker: ok");
