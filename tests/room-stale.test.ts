// 停滞账的判定与收账 (2026-12-11): 陈旧 GC 的判据 (shared/room-stale)、人名下 duty 到顶自动收账、
// 停审批卡的升级。三个都是纯函数, 用 fixture 直接构造账本行。
import assert from "node:assert/strict";
import { DAEMON, applyOp, type MsgRow } from "../shared/room.js";
import { buildClosedDone, buildDescendantActivity, buildOpenChildDuties, groupSysOf, overdueDue, parkedOverdue } from "../shared/room-overdue.js";
import { staleDutyDue } from "../shared/room-stale.js";
import { staleGcAutoDue } from "../daemon/room-stale-gc.js";
import { ConfigSchema } from "../shared/config.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), C = W(uid(3)), T = H("T1");
const MIN = 60_000;
const H24 = 24 * 60 * MIN;
const O = { minIdleMs: H24, humanWaitMs: H24 };
const ctxOf = (states: ReturnType<typeof room>[]) => ({
  descendant: buildDescendantActivity(states),
  openChild: buildOpenChildDuties(states, () => true),
  closedDone: buildClosedDone(states),
  planActive: () => false,
});
/** 落一条 daemon 的 system 行 (模拟逾期提醒 / 停卡通知)。 */
const addSys = (s: ReturnType<typeof room>, at: number, sys: string, re: string[], text = "x"): MsgRow => {
  const row: MsgRow = { op: "msg", at, room: s.id, id: "sys." + at, seq: s.seq + 1, author: DAEMON, ord: 0, speak: "daemon", kind: "system", sys, re, text, wake: [], origin: "daemon" };
  applyOp(s, row);
  return row;
};

// ① 陈旧 GC: 空闲到阈值才收; 人问的账按 humanWaitMin; 子件还开着不收; 活跃 plan 不收; 球在人手里不收
{
  const s = room("chat:wrS", [A, B]);
  const ask = say(s, { author: A, kind: "task", to: [B], text: "做" });
  const ctx = ctxOf([s]);
  assert.equal(staleDutyDue(s, ask.at + H24 - MIN, O, ctx).length, 0, "没到阈值不收");
  assert.equal(staleDutyDue(s, ask.at + H24 + MIN, O, ctx).length, 1, "到阈值收");

  const h = room("chat:wrT", [A, T]);
  const q = say(h, { author: T, kind: "say", origin: "inbound", to: [A], text: "帮个忙" });
  const ctxH = ctxOf([h]);
  const o2 = { minIdleMs: 10 * MIN, humanWaitMs: 60 * MIN };
  assert.equal(staleDutyDue(h, q.at + 25 * MIN, o2, ctxH).length, 0, "人问的账多给宽限");
  assert.equal(staleDutyDue(h, q.at + 61 * MIN, o2, ctxH).length, 1, "过了 humanWait 才收");

  // 子件: B 把这条活派给 C (for 指向上游); 子件还开着 → 上游不收
  const d = room("adhoc:00000011", [A, B, C]);
  const up = say(d, { author: A, kind: "task", to: [B], text: "上游" });
  const down = say(d, { author: B, kind: "task", to: [C], text: "下游", for: up.id });
  const upHits = (): number => staleDutyDue(d, up.at + 25 * 60 * MIN, O, ctxOf([d])).filter((x) => x.duty.msg === up.id).length;
  assert.equal(upHits(), 0, "血缘里有未关子件, 不收上游");
  say(d, { author: C, kind: "reply", status: "done", statusGiven: true, re: [down.id], text: "完" });
  assert.equal(upHits(), 1, "子件关了才收上游");

  // 活跃 plan 下的账不收
  const p = room("adhoc:00000012", [A, B]);
  const pa = say(p, { author: A, kind: "task", to: [B], text: "计划里", planId: "p1" });
  assert.equal(staleDutyDue(p, pa.at + 25 * 60 * MIN, O, { ...ctxOf([p]), planActive: () => true }).length, 0, "活跃 plan 不收");
  assert.equal(staleDutyDue(p, pa.at + 25 * 60 * MIN, O, { ...ctxOf([p]), planActive: () => false }).length, 1, "plan 没了才收");

  // 球在人手里: B 已 need 反问 T 且 T 名下账还开着 → B 这条不算停滞
  const b = room("chat:wrU", [A, B, T]);
  const bq = say(b, { author: T, kind: "say", origin: "inbound", to: [B], text: "问一下" });
  say(b, { author: B, kind: "reply", status: "need", statusGiven: true, re: [bq.id], text: "哪个?" });
  const hits = staleDutyDue(b, bq.at + 25 * 60 * MIN, O, ctxOf([b]));
  assert.equal(hits.filter((x) => x.holder.id === B.id).length, 0, "等人回话不是停滞");
  assert.equal(hits.filter((x) => x.holder.id === T.id).length, 1, "人名下那条没回话的账照收");
}

// ①b 没有 host 的 room: host 槽位的账永远不会落到任何人头上 —— 照常按阈值收, holder 缺省
{
  const s = room("chat:wrW", [T]);
  const q = say(s, { author: T, kind: "say", origin: "inbound", text: "有人在吗" });
  const hits = staleDutyDue(s, q.at + 25 * 60 * MIN, O, ctxOf([s]));
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.holder, undefined);
  assert.match(hits[0]!.reason, /没有 host/);
}

// ② 人名下 duty 到 humanMaxReminds 之后再过 humanCloseMs → level=close (自动收账), 之前不给
{
  const s = room("chat:wrV", [A, T]);
  const q = say(s, { author: T, kind: "say", origin: "inbound", to: [A], text: "麻烦" });
  const n = say(s, { author: A, kind: "reply", status: "need", statusGiven: true, re: [q.id], text: "哪个分支?" });
  const o = { remindMs: 60 * MIN, groupMs: 120 * MIN, humanMaxReminds: 2, humanCloseMs: 60 * MIN };
  const levels = (now: number) => overdueDue(s, now, o).filter((x) => x.holder.kind === "human" && x.duty.msg === n.id).map((x) => x.level);
  const r1 = addSys(s, n.at + 121 * MIN, groupSysOf(T.id), [n.id]); // 第 1 次
  assert.deepEqual(levels(r1.at + 240 * MIN), ["group"], "还在提醒次数内 (距上一条提醒 120×2)");
  const r2 = addSys(s, r1.at + 240 * MIN, groupSysOf(T.id), [n.id]); // 第 2 次 = 到顶
  assert.deepEqual(levels(r2.at + 59 * MIN), [], "到顶后先等宽限");
  assert.deepEqual(levels(r2.at + 61 * MIN), ["close"], "宽限过完 → close");
}

// ②b 引导 / 未绑定幽灵房: 引导开给人的 need 不收账 (不唤醒重问)、引导名下的账不催; stale-gc 也不动
{
  const G = W(uid(7));
  const s = room("chat:opkGHOST", [G, T]);
  const q = say(s, { author: T, kind: "say", origin: "inbound", text: "帮我看下" });
  const n = say(s, { author: G, kind: "reply", status: "need", statusGiven: true, re: [q.id], text: "给个目录?" });
  // 另一个 room: 引导名下 (host 槽位) 还有一条没人回的账 (不是 need, 不会抑制提醒)
  const s2 = room("chat:opkGHOST2", [G, T]);
  say(s2, { author: T, kind: "say", origin: "inbound", text: "再看一个" });
  const o = { remindMs: 60 * MIN, groupMs: 120 * MIN, humanMaxReminds: 1, humanCloseMs: 60 * MIN };
  const quiet = (u: string): boolean => u === G.id;
  const r1 = addSys(s, n.at + 121 * MIN, groupSysOf(T.id), [n.id]); // 已到 humanMaxReminds
  const at = r1.at + 61 * MIN;
  assert.deepEqual(overdueDue(s, at, o, undefined, undefined, undefined, undefined, quiet).filter((h) => h.duty.msg === n.id), [],
    "引导开给人的 need 到顶不收账 (收了会唤醒它重问)");
  assert.deepEqual(overdueDue(s2, at, o, undefined, undefined, undefined, undefined, quiet).filter((h) => h.holder.kind === "wizard"), [],
    "引导名下的账不催");
  assert.ok(overdueDue(s, at, o).some((h) => h.duty.msg === n.id && h.level === "close"), "对照: 普通 wizard 的 need 照旧 close");
  assert.ok(overdueDue(s2, at, o).some((h) => h.holder.kind === "wizard" && h.level === "remind"), "对照: 普通 wizard 照旧 remind");
  // stale-gc: 涉及引导的账不收
  const sgO = { minIdleMs: 24 * 60 * MIN, humanWaitMs: 24 * 60 * MIN };
  const t = r1.at + 25 * 60 * MIN;
  assert.ok(staleDutyDue(s, t, sgO, ctxOf([s])).some((x) => x.duty.msg === n.id), "对照: 普通账 stale-gc 会收 guide 开给人的 need");
  assert.ok(!staleDutyDue(s, t, sgO, { ...ctxOf([s]), quietWizard: (u) => quiet(u) }).some((x) => x.duty.msg === n.id),
    "引导 / 幽灵房: stale-gc 不收 (不触发唤醒重问)");
}

// ③ 停在审批卡: 逾期 ≥ groupMs 且还没落过 group 行才给一次; 已有 group 行不重复
{
  const s = room("adhoc:00000021", [A, B]);
  const ask = say(s, { author: A, kind: "task", to: [B], text: "停车" });
  const o = { remindMs: 60 * MIN, groupMs: 120 * MIN };
  const hits = () => parkedOverdue(s, ask.at + 121 * MIN, o, () => true, undefined, undefined, () => true);
  assert.equal(hits().length, 1);
  addSys(s, ask.at + 121 * MIN, groupSysOf(B.id), [ask.id]);
  assert.equal(hits().length, 0, "已经提示过就不再落");
}

// ④ 定时兜底判据: autoRunMin > 0 且距上次跑满这么多分钟才跑; 0 = 关 (只显式触发)
{
  const t0 = 1_000_000;
  assert.equal(staleGcAutoDue(t0, t0 + 59 * MIN, 0), false, "0 = 关 (不自动跑)");
  assert.equal(staleGcAutoDue(t0, t0 + 59 * MIN, 60), false, "差 1 分钟不跑");
  assert.equal(staleGcAutoDue(t0, t0 + 60 * MIN, 60), true, "满间隔跑一轮");
  assert.equal(staleGcAutoDue(t0, t0 + 120 * MIN, 60), true, "上次之后一直没跑, 满足就继续");
}

// ⑤ 缺省开启定时兜底: 长期无人动的账不用人记得去清
assert.equal(ConfigSchema.shape.rooms.parse(undefined).staleGc.autoRunMin, 60);

console.log("room-stale ok");
