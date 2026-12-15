// 统计 P3: 账本落行 → 停滞事件行 (shared/stats-events.ts); 60s 采样分类 (daemon/stats-sampler.ts);
// 采样 / 事件 / 叫醒延迟进视图; 泳道 (欠账闲着 / 审批 / 标记)。
// 运行: npx tsx tests/stats-events.test.ts
import assert from "node:assert/strict";
import { DAEMON, type MsgRow, type RoomOp } from "../shared/room.js";
import { statEventsOfOps } from "../shared/stats-events.js";
import { zombieSysOf } from "../shared/room-overdue.js";
import { AGG_STEP, buildLanes, buildView, foldRows, type EventRow, type SampleRow, type StatRow, type TurnRow } from "../shared/stats.js";
import { classify, memOf, owesSplitOf, sampleOf, sampledCandidatesOf } from "../daemon/stats-sampler.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const A = uid(1), B = uid(2);
const targetOf = (u: string): string | undefined => ({ [A]: "chat:a", [B]: "chat:b" })[u];
const R = "chat:wrE";
const s = room(R, [H("U1"), W(A), W(B)], 1_000);
const ask = say(s, { author: W(A), kind: "ask", to: [W(B)], text: "干活" }, { now: 10_000 });
assert.deepEqual(ask.wake, [B], "前提: ask 唤醒 B");

// ── 停滞类 sys 行 → r 行 (谁、哪个 room、什么时刻) ──────────────────────
const sysRow = (extra: Partial<MsgRow>, at: number): MsgRow => ({ ...ask, id: "sys" + at, seq: s.seq + 1, at, author: DAEMON, kind: "trigger", origin: "daemon", wake: [], to: undefined, re: [ask.id], text: "催", ...extra } as MsgRow);
const remind = statEventsOfOps(s, [sysRow({ sys: "overdue-remind", to: [W(B)] }, 70_000)], targetOf);
assert.deepEqual(remind, [{ k: "r", t: 70_000, e: "overdue-remind", w: "chat:b", room: R }], "remind: 记在被催的 B 名下");
const group = statEventsOfOps(s, [sysRow({ sys: "overdue-group@" + B, kind: "system" }, 80_000)], targetOf);
assert.equal(group[0]?.e, "overdue-group");
assert.equal(group[0]?.w, "chat:b", "group: holder uid 在 sys 里");
const und = statEventsOfOps(s, [sysRow({ sys: "undelivered", kind: "system", to: [W(A)] }, 90_000)], targetOf);
assert.equal(und[0]?.w, "chat:b", "undelivered: 主语是那条 duty 的处理人 (B), 不是收话的 asker (A)");
assert.deepEqual(statEventsOfOps(s, [sysRow({ sys: "after-wake" }, 95_000)], targetOf), [], "不认识的 sys 不产出");
assert.deepEqual(statEventsOfOps(undefined, [sysRow({ sys: "pane-revive", to: [W(B)] }, 1)], targetOf), [], "room 还没建: 不产出");
assert.equal(statEventsOfOps(s, [sysRow({ sys: "pane-revive", to: [W(B)] }, 96_000)], targetOf)[0]?.e, "pane-revive");
const zombie = statEventsOfOps(s, [sysRow({ sys: zombieSysOf(B), kind: "system" }, 97_000)], targetOf);
assert.deepEqual(zombie, [{ k: "r", t: 97_000, e: "overdue-group", w: "chat:b", room: R }], "僵尸升级行也记作 overdue-group 停滞事件");

// ── 叫醒延迟: 游标之后最早一条 wake∋B 的行落账 → 批量 seen 的时刻 ──────────
const seenOp: RoomOp = { op: "seen", at: 41_000, room: R, who: W(B), seq: ask.seq, batch: true };
const wake = statEventsOfOps(s, [seenOp], targetOf);
assert.deepEqual(wake, [{ k: "r", t: 41_000, e: "wake", w: "chat:b", room: R, ms: 41_000 - ask.at }], "延迟 = seen.at − 该行 at");
assert.deepEqual(statEventsOfOps(s, [{ ...seenOp, batch: undefined } as RoomOp], targetOf), [], "非批量 seen (座位推进) 不是叫醒");
assert.deepEqual(statEventsOfOps(s, [{ ...seenOp, who: W(A) } as RoomOp], targetOf), [], "游标之后没有 wake∋它的行 = 没有叫醒可记");

// ── 采样分类 ─────────────────────────────────────────────────────────
assert.equal(classify(false, false), "working");
assert.equal(classify(false, true), "parked", "idleVerdict 把「闲着却悬着工具调用」也报成 false: parkedNow 优先, 否则审批卡全被算成工作中");
assert.equal(classify(true, true), "parked");
assert.equal(classify(true, false), "idle");
assert.equal(classify(undefined, false), "idle", "认不得的后端按闲算");
const smp = sampleOf({
  live: [
    { target: "chat:a", uid: A, idleVerdict: false, parked: false },
    { target: "chat:b", uid: B, idleVerdict: true, parked: false },     // 闲着 + 名下有账 → ow
    { target: "chat:c", uid: uid(3), idleVerdict: false, parked: true }, // 停在审批卡 (idleVerdict 对它报 false)
    { target: "chat:d", uid: uid(4), idleVerdict: true, parked: false }, // 闲着无账
  ],
  owing: new Set([B, uid(3)]), cold: 40, memAvailMb: 812, swapUsedMb: 100,
}, 5_000);
assert.deepEqual([smp.wk, smp.pk, smp.ow, smp.id, smp.cd], [1, 1, 1, 1, 40]);
assert.deepEqual([smp.owT, smp.pkT, smp.mem, smp.sw], [["chat:b"], ["chat:c"], 812, 100]);
assert.deepEqual(memOf("MemTotal: 1 kB\nMemAvailable:  2097152 kB\nSwapTotal: 4194304 kB\nSwapFree: 3145728 kB\n"), { memAvailMb: 2048, swapUsedMb: 1024 });
assert.deepEqual(memOf("nothing"), {}, "读不到 = 空, 不抛");

// ── 坏账/等人分类: waiting 收两种球在别处 (human / wizard), owe 只在 ballElsewhere=false 计 ──
{
  const u1 = uid(11), u2 = uid(12), u3 = uid(13), u4 = uid(14);
  const r = owesSplitOf([
    { uid: u1, ball: "human" }, { uid: u1, ball: "human" },          // 纯等人回话
    { uid: u2, ball: "wizard" },                                     // 等同伴 / after
    { uid: u3, ball: "human" }, { uid: u3, ball: "wizard" },         // 等两类混在一起也还只是等
    { uid: u4, ball: "human" }, { uid: u4, ball: false },            // 一条等人 + 一条真欠活 → 仍算欠活 (红底)
  ]);
  assert.deepEqual([...r.owing].sort(), [u1, u2, u3, u4].sort(), "名下有未结 duty 的都进 owing");
  assert.deepEqual([...r.waiting].sort(), [u1, u2, u3].sort(), "waiting = 球全在别处 (人 / 同伴); 混一条真欠活就不算");
  assert.equal(r.waiting.has(u4), false, "一条等人 + 一条欠活 → 不算纯等人, owe 计");
  // sampleOf: wizard-ball waiting 不再落红底 owT; 真欠活的才写 owT
  const smp2 = sampleOf({
    live: [
      { target: "chat:u1", uid: u1, idleVerdict: true, parked: false },
      { target: "chat:u2", uid: u2, idleVerdict: true, parked: false },
      { target: "chat:u4", uid: u4, idleVerdict: true, parked: false },
    ],
    owing: r.owing, waiting: r.waiting, cold: 0,
  }, 9_000);
  assert.deepEqual(smp2.owT, ["chat:u4"], "只有 ballElsewhere=false 的落 owT");
  assert.deepEqual((smp2.whT ?? []).sort(), ["chat:u1", "chat:u2"], "等人回话 + 等同伴/after 都进 whT");
  assert.equal(smp2.ow, 1);
  assert.equal(smp2.wh, 2);
}

// ── 冷 attach (spawn-mode 无 pane) 不算 live: 不写 owT, 计入 cold ──
{
  const all = [
    { target: "chat:live", uid: uid(21) }, { target: "chat:cold", uid: uid(22) }, { target: "chat:none", uid: uid(23) },
  ];
  const attached = (t: string): boolean => t === "chat:live" || t === "chat:cold"; // restoreFromStore 给无 pane 的也挂 attach
  const alive = (t: string): boolean => t === "chat:live";
  const p2 = sampledCandidatesOf(all, attached, alive);
  assert.deepEqual(p2.live.map((w) => w.target), ["chat:live"], "只有真有活 pane 的 attach 才算 live");
  assert.equal(p2.cold, 2, "spawn-mode 无 pane attach + 没 attach 的都在 cold");
  const smp3 = sampleOf({
    live: p2.live.map((w) => ({ ...w, idleVerdict: true, parked: false })),
    owing: new Set([uid(21), uid(22)]), cold: p2.cold,
  }, 10_000);
  assert.deepEqual(smp3.owT, ["chat:live"], "冷 attach 的欠账不写进 owT / 红底");
  assert.equal(smp3.cd, 2);
}

// ── 采样 / 事件 / 叫醒延迟 → 视图 ───────────────────────────────────
const T0 = Date.parse("2026-12-01T00:00:00Z");
const samp = (min: number, o: Partial<SampleRow>): SampleRow => ({ k: "s", t: T0 + min * 60_000, wk: 0, pk: 0, id: 0, cd: 0, ow: 0, ...o });
const ev = (min: number, e: EventRow["e"], o: Partial<EventRow> = {}): EventRow => ({ k: "r", t: T0 + min * 60_000, e, w: "chat:b", room: R, ...o });
{
  const rows: StatRow[] = [
    samp(0, { wk: 2, id: 1, mem: 1000 }), samp(1, { wk: 4, pk: 1, id: 1, mem: 800 }),   // 桶 0: 平均 wk 3, pk 0.5
    samp(6, { ow: 2, id: 3 }),                                                           // 桶 1
    ev(1, "overdue-remind"), ev(2, "overdue-remind"), ev(7, "pane-revive"),
    ev(3, "wake", { ms: 10_000 }), ev(4, "wake", { ms: 90_000 }),
  ];
  const b = foldRows(rows, T0, T0 + 86_400_000);
  const v = buildView(b, "6h", T0 + 6 * 3600_000);
  const i0 = Math.floor((T0 - v.from) / v.step);
  assert.equal(v.states.wk[i0], 3, "每格平均 = 样本和 / 样本数");
  assert.equal(v.states.pk[i0], 0.5);
  assert.equal(v.states.ow[i0 + 1], 2);
  assert.equal(v.states.mem[i0], 900, "内存平均只按带 mem 的样本算");
  assert.equal(v.states.wk[v.n - 1], null, "没有采样的格 = null (采样出现之前的历史)");
  assert.equal(v.eventTotals["overdue-remind"], 2);
  assert.equal(v.events["pane-revive"]![i0 + 1], 1);
  assert.equal(v.wake.total.n, 2, "两次叫醒进直方图");
  assert.ok(v.wake.total.p50! >= 8_000 && v.wake.total.p50! <= 100_000);
  // 合并无损: 并成 30 分钟的桶后合计不变
  const v7 = buildView(b, "7d", T0 + 86_400_000);
  assert.equal(v7.eventTotals["overdue-remind"], 2);
  assert.equal(v7.wake.total.n, 2);
  // 没有任何采样的窗口: states 全 null, 视图仍成立
  assert.ok(buildView({}, "6h", T0).states.wk.every((x) => x === null));
  assert.equal(AGG_STEP, 300_000);
}

// ── 泳道: 轮成段, 欠账 / 审批时段, 标记 ─────────────────────────────────
{
  const turn = (w: string, a: number, b: number, n = 2): TurnRow => ({ k: "t", s: T0 + a * 60_000, e: T0 + b * 60_000, w, n });
  const rows: StatRow[] = [
    turn("chat:a", 0, 10), turn("chat:a", 20, 25), turn("chat:b", 2, 4), { k: "t", s: T0, e: T0 + 1000 },   // 最后一条没有 w: 不进泳道
    // b: 第 5~8 分钟闲着但欠账 (4 个连续采样拼成一段), 第 30 分钟那一个单独成段; c: 一个从没跑过轮、只停在审批卡上的 wizard
    ...[5, 6, 7, 8, 30].map((m) => samp(m, { ow: 1, owT: ["chat:b"] })),
    samp(12, { pk: 1, pkT: ["chat:c"] }), samp(13, { pk: 1, pkT: ["chat:c"] }),
    ev(6, "overdue-remind"), ev(9, "wake", { ms: 5_000 }), ev(10, "wake", { ms: 120_000 }),
  ];
  const L = buildLanes(rows, T0, T0 + 3600_000);
  assert.equal(L.sampled, true);
  assert.deepEqual(L.lanes.map((l) => l.w), ["chat:a", "chat:b", "chat:c"], "按忙 + 停滞排序; 只停在审批卡的 c 也有一行");
  const a = L.lanes[0]!, b = L.lanes[1]!, c = L.lanes[2]!;
  assert.deepEqual(a.turns.map((t) => [t[0], t[1]]), [[T0, T0 + 600_000], [T0 + 1_200_000, T0 + 1_500_000]], "轮按开始排序, 截到窗口里");
  assert.deepEqual(b.owe, [[T0 + 5 * 60_000, T0 + 9 * 60_000], [T0 + 30 * 60_000, T0 + 31 * 60_000]], "连续采样拼成一段, 断开就分段");
  assert.deepEqual(c.park, [[T0 + 12 * 60_000, T0 + 14 * 60_000]]);
  assert.deepEqual(b.marks.map((m) => [m[1], m[2]]), [["overdue-remind", undefined], ["wake", 120_000]], "叫醒只有超过阈值 (60s) 的才打标记; 催办必打");
  assert.equal(b.marks[0]![0], T0 + 6 * 60_000, "标记时刻 = 账本行时刻");
  // 只有快速叫醒的 wizard 不单开一行
  assert.ok(!buildLanes([...rows, ev(11, "wake", { w: "chat:z", ms: 800 })], T0, T0 + 3600_000).lanes.some((l) => l.w === "chat:z"), "秒级叫醒不是停滞, 没有泳道");
  // 窗口外的采样 / 事件不进
  assert.equal(buildLanes(rows, T0 + 7200_000, T0 + 10_800_000).lanes.length, 0);
  // topN 截断
  assert.equal(buildLanes(rows, T0, T0 + 3600_000, 1).lanes.length, 1);
  assert.equal(buildLanes([{ k: "t", s: T0, e: T0 + 1000, w: "chat:x" }], T0, T0 + 3600_000).sampled, false, "没有采样 = sampled:false (前端提示「采样之前的历史没有停滞信息」)");
}

console.log("stats-events.test ok");
