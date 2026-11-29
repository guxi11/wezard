// 后台任务计时: 环形缓冲 / 超线 warn (限频) / 同步段 vs 总耗时 / 抛错与拒绝透传 / 聚合 / loop-lag 告警带 background。
// 运行: npx tsx tests/bg-tasks.test.ts
import assert from "node:assert/strict";
import { createBgTracker, summarize } from "../daemon/bg-tasks.js";
import { startLoopLagMonitor } from "../daemon/loop-lag.js";
import { createToolLatency, percentile } from "../daemon/tool-latency.js";

let t = 1_000_000;
const clock = (): number => t;
const warns: Array<{ f: Record<string, unknown>; msg: string }> = [];
const log = { warn: (f: Record<string, unknown>, msg: string) => warns.push({ f, msg }) };
const bg = createBgTracker({ log, now: clock, warnMs: 300, capacity: 4, warnEveryMs: 60_000 });

// 同步任务: 返回值透传, 耗时进缓冲; 快任务不 warn
assert.equal(bg.track("fast", () => { t += 10; return 42; }), 42);
assert.equal(warns.length, 0);
assert.deepEqual(bg.runs().map((r) => [r.name, r.ms, r.syncMs, r.ok]), [["fast", 10, 10, true]]);

// 慢同步任务: warn 带任务名 + 数字, 提示堵了事件循环
bg.track("slow", () => { t += 450; });
assert.equal(warns.length, 1);
assert.equal(warns[0]!.f.task, "slow");
assert.equal(warns[0]!.f.ms, 450);
assert.match(warns[0]!.msg, /堵住了事件循环/);

// 限频: 60s 内同名再慢不再 warn, 被压掉的次数随下一条带出
bg.track("slow", () => { t += 400; });
assert.equal(warns.length, 1);
t += 61_000;
bg.track("slow", () => { t += 500; });
assert.equal(warns.length, 2);
assert.equal(warns[1]!.f.suppressed, 1);

// 抛错: 原样抛出, 记 ok=false
assert.throws(() => bg.track("boom", () => { t += 5; throw new Error("x"); }), /x/);
assert.equal(bg.runs().at(-1)!.ok, false);

// 环形缓冲上限 (capacity=4)
assert.equal(bg.runs().length, 4);

// 异步: 总耗时含 await, syncMs 只含同步段; 此刻在跑的能被看见; 拒绝透传
const asyncDone = (async () => {
  const p = bg.track("async", async () => { t += 20; await Promise.resolve(); t += 700; return "v"; });
  assert.deepEqual(bg.running().map((r) => r.name), ["async"], "没收口前在 running 里");
  assert.equal(await p, "v");
})();
await asyncDone;
const a = bg.runs().at(-1)!;
assert.deepEqual([a.name, a.syncMs, a.ms], ["async", 20, 720]);
assert.match(warns.at(-1)!.msg, /多半在等 IO/, "同步段短 = 不冤枉成堵循环");
assert.deepEqual(bg.running(), []);
await assert.rejects(bg.track("rej", () => Promise.reject(new Error("no"))), /no/);
assert.equal(bg.runs().at(-1)!.ok, false);

// wrap: 参数透传
const add = bg.wrap("add", (x: number, y: number) => x + y);
assert.equal(add(2, 3), 5);

// recent: 窗口内按任务名聚合, 最大同步耗时在前
const sum = summarize([
  { name: "a", at: 1, ms: 10, syncMs: 10, ok: true }, { name: "a", at: 2, ms: 30, syncMs: 5, ok: true },
  { name: "b", at: 3, ms: 20, syncMs: 20, ok: true },
]);
assert.deepEqual(sum.map((s) => [s.name, s.count, s.totalMs, s.maxMs, s.maxSyncMs]), [["b", 1, 20, 20, 20], ["a", 2, 40, 30, 10]]);
t += 100_000;
assert.deepEqual(bg.recent(30_000), [], "太旧的不在窗口里");

// loop-lag 告警带 background: 卡顿能指认到任务
const lagWarns: Array<Record<string, unknown>> = [];
const real = createBgTracker();
const mon = startLoopLagMonitor({
  log: { warn: (f) => lagWarns.push(f) },
  background: (ms) => ({ recent: real.recent(ms), running: real.running() }),
  windowMs: 300, resolutionMs: 10, p99WarnMs: 100, maxWarnMs: 150,
});
try {
  await new Promise((r) => setTimeout(r, 60));
  real.track("room-overdue", () => { const s = Date.now(); while (Date.now() - s < 300); });
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(lagWarns.length >= 1, "超线 warn");
  const bgField = lagWarns[0]!.background as { recent: Array<{ name: string; maxSyncMs: number }>; running: unknown[] };
  assert.equal(bgField.recent[0]!.name, "room-overdue");
  assert.ok(bgField.recent[0]!.maxSyncMs >= 250);
  const peak = mon.takePeak();
  assert.ok(peak.max >= 200, `峰值带出 ${peak.max}`);
  assert.deepEqual(mon.takePeak(), { p99: 0, max: 0 }, "取走即清零");
} finally { mon.stop(); }

// 工具延迟: 窗口 / 上限 / p50
assert.equal(percentile([], 50), undefined);
assert.equal(percentile([5, 1, 3], 50), 3);
const lat = createToolLatency(3);
[10, 20, 30, 40].forEach((ms, i) => lat.record("wizard_roster", ms, 1000 + i));
assert.equal(lat.count("wizard_roster", 10_000, 1010), 3, "每工具只留最近 3 个");
assert.equal(lat.p50("wizard_roster", 10_000, 1010), 30);
assert.equal(lat.p50("wizard_roster", 5, 5000), undefined, "窗口外 = 没样本");
assert.equal(lat.p50("delegate", 10_000, 1010), undefined);

console.log("bg-tasks ok");
