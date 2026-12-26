// 「做」一段的接缝: 消息装饰 (派活 / 回复 / 摘要) · 看板卡片补摘要与「正在」· wizard 名片的欠 / 被欠。
import assert from "node:assert/strict";
import { buildDutyBoard, type BoardEnv } from "../shared/duty-board.js";
import { debtsOf, enrichBoard, msgDecorator, type TurnReader } from "../shared/duty-enrich.js";
import { toRoomMsg } from "../shared/room-view.js";
import type { RenderNames } from "../shared/room.js";
import { room, say, uid, W } from "./room-fixture.js";

const MIN = 60_000;
const A = W(uid(1)), B = W(uid(2));
const names: RenderNames = { nameOf: (w) => (w.kind === "human" ? "张三" : w.id === A.id ? "alice" : "bob"), roomLabel: (r) => "L:" + r };
const T = { remindMs: 60 * MIN, groupMs: 120 * MIN };
const env = (now: number, extra: Partial<BoardEnv> = {}): BoardEnv => ({ names, now, thresholds: T, ...extra });

const s = room("adhoc:e", [A, B]);
const t1 = say(s, { author: A, kind: "task", to: [B], text: "改 README, 删掉孤儿图片" }, { now: 1 * MIN });
const r1 = say(s, { author: B, kind: "reply", re: [t1.id], status: "done", statusGiven: true, text: "已删, commit 928a114" }, { now: 3 * MIN });
const t2 = say(s, { author: A, kind: "task", to: [B], text: "重写介绍页的第二屏" }, { now: 4 * MIN });

const turnOfRow: Record<string, string> = { [r1.id]: "T1" };
const rd: TurnReader = {
  turnOf: (m) => turnOfRow[m.id],
  digestOf: (t) => (t === "T1" ? "8 次工具调用 · 改 README.md · commit 928a114 · 45s" : t === "LIVE" ? "3 次工具调用 · 改 site/index.html" : ""),
  liveOf: (u) => (u === B.id ? { line: { tool: "Edit", target: "site/index.html", at: 5 * MIN }, dg: "3 次工具调用 · 改 site/index.html" } : undefined),
};

// ── 消息装饰 ──
{
  const deco = msgDecorator([s], names)(rd.digestOf);
  const ask = deco({ ...toRoomMsg(t1, names) });
  assert.equal(ask.duties!.length, 1);
  assert.deepEqual([ask.duties![0]!.open, ask.duties![0]!.status, ask.duties![0]!.holderName], [false, "done", "bob"]);
  assert.equal(ask.dg, undefined, "派活行没有 turn, 不挂摘要");
  const rep = deco({ ...toRoomMsg(r1, names), turn: "T1" });
  assert.equal(rep.closed![0]!.title, "改 README, 删掉孤儿图片");
  assert.equal(rep.dg, "8 次工具调用 · 改 README.md · commit 928a114 · 45s");
  const open = deco({ ...toRoomMsg(t2, names) });
  assert.equal(open.duties![0]!.open, true);
  assert.equal(deco({ ...toRoomMsg(t2, names), room: "nowhere" }).duties, undefined, "不在已载入账本里的 room: 不挂标, 不报错");
}

// ── 看板补「做」 ──
{
  const live = { alive: true, busy: true };
  const b = buildDutyBoard([s], { tree: true }, env(10 * MIN, { holderState: () => live }));
  const done = b.columns.done.cards[0]!, run = [...b.columns.open.cards, ...b.columns.overdue.cards][0]!;
  assert.equal(run.blocker, "running");
  enrichBoard(b, [s], names, rd);
  assert.equal(done.dg, "8 次工具调用 · 改 README.md · commit 928a114 · 45s", "已关: 关账那一轮的摘要");
  assert.deepEqual(run.live, { tool: "Edit", target: "site/index.html", at: 5 * MIN }, "在跑: 持有人此刻的最后一次调用");
  assert.equal(run.dg, "3 次工具调用 · 改 site/index.html");
  // 树里是同一份卡
  const inTree = b.tree!.roots.flatMap((r) => [r.card, ...r.children.map((c) => c.card)]);
  assert.ok(inTree.includes(done) && inTree.includes(run));
}
// 读不到 turn / 不在跑: 什么都不挂
{
  const b = buildDutyBoard([s], {}, env(10 * MIN, { holderState: () => ({ alive: true, busy: false }) }));
  enrichBoard(b, [s], names, { turnOf: () => undefined, digestOf: () => "", liveOf: () => undefined });
  const cards = Object.values(b.columns).flatMap((c) => c.cards);
  assert.ok(cards.length >= 2 && cards.every((c) => c.dg === undefined && c.live === undefined));
}

// ── 名片: 欠谁 / 谁欠我 ──
{
  const s2 = room("adhoc:d", [A, B]);
  const x = say(s2, { author: A, kind: "ask", to: [B], text: "看下这个报错。线上白屏" }, { now: 1 * MIN });
  say(s2, { author: B, kind: "ask", to: [A], text: "要我连生产吗?" }, { now: 2 * MIN });
  const done = say(s2, { author: A, kind: "ask", to: [B], text: "已经做完的" }, { now: 3 * MIN });
  say(s2, { author: B, kind: "reply", re: [done.id], status: "done", statusGiven: true, text: "ok" }, { now: 4 * MIN });
  const d = debtsOf([s2], B.id, names);
  assert.deepEqual([d.owesTotal, d.owedTotal], [1, 1], "已关的不算");
  assert.deepEqual([d.owes[0]!.msg, d.owes[0]!.other, d.owes[0]!.title], [x.id, "alice", "看下这个报错 线上白屏"]);
  assert.equal(d.owed[0]!.other, "alice");
  assert.deepEqual(debtsOf([s2], uid(9), names), { owes: [], owesTotal: 0, owed: [], owedTotal: 0 });
}
console.log("duty-enrich ok");
