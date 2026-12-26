// duty 看板的纯函数: 分列 (超时 / 开着 / 完成 / 取消·passed) + 时间范围 + 当事人 / room / 频道过滤 + 限条数 + 预筛。
import assert from "node:assert/strict";
import { buildDutyBoard, loadCut, roomWorthLoading, whoOfRef, type BoardEnv } from "../shared/duty-board.js";
import { dutyMarksOf } from "../shared/room-view.js";
import { overdueDue, overdueStateOf } from "../shared/room-overdue.js";
import type { RenderNames } from "../shared/room.js";
import { H, room, say, uid, W } from "./room-fixture.js";

const MIN = 60_000;
const A = W(uid(1)), B = W(uid(2)), C = W(uid(3)), U = H("U1");
const names: RenderNames = {
  nameOf: (w) => w.kind === "human" ? "张三" : w.id === A.id ? "alice" : w.id === B.id ? "bob" : "carol",
  roomLabel: (r) => "L:" + r,
};
const T = { remindMs: 60 * MIN, groupMs: 120 * MIN };
const env = (now: number, extra: Partial<BoardEnv> = {}): BoardEnv => ({ names, now, thresholds: T, ...extra });
let n = 0; // judge 会按 (author, to, text) 去重: 每条 ask 的正文必须不同
const ask = (s: ReturnType<typeof room>, to = B, at = 0, text = "干活" + ++n) => say(s, { author: A, kind: "ask", to: [to], text }, { now: at });
const close = (s: ReturnType<typeof room>, id: string, status: "done" | "canceled" | "passed", at: number, by = B) =>
  say(s, { author: by, kind: "reply", re: [id], status, statusGiven: true, text: "ok" }, { now: at });
const ids = (b: ReturnType<typeof buildDutyBoard>, c: keyof ReturnType<typeof buildDutyBoard>["columns"]) => b.columns[c].cards.map((x) => x.msg);

// ── 分列 ──
{
  const s = room("adhoc:a", [A, B, C]);
  const open = ask(s, B, 100 * MIN);          // 开着, 刚开
  const stale = ask(s, B, 0, "老账");          // 开着, 超过 remind
  const done = ask(s, C, 10 * MIN); close(s, done.id, "done", 20 * MIN, C);
  const cancel = ask(s, C, 11 * MIN); close(s, cancel.id, "canceled", 21 * MIN, C);
  const passed = ask(s, C, 12 * MIN); close(s, passed.id, "passed", 22 * MIN, C);
  const b = buildDutyBoard([s], {}, env(130 * MIN));
  assert.deepEqual(ids(b, "overdue"), [stale.id], "idle ≥ remindMs 的开着账进超时列");
  assert.deepEqual(ids(b, "open"), [open.id]);
  assert.deepEqual(ids(b, "done"), [done.id]);
  assert.deepEqual(ids(b, "dropped").sort(), [cancel.id, passed.id].sort(), "canceled 与 passed 同列");
  const c = b.columns.done.cards[0]!;
  assert.equal(c.askerName, "alice"); assert.equal(c.holderName, "carol"); assert.equal(c.closedAt, 20 * MIN); assert.equal(c.closeStatus, "done");
  assert.match(c.summary, /^干活\d+$/); assert.equal(c.roomLabel, "L:adhoc:a");
  assert.ok(b.columns.overdue.cards[0]!.idleMs! >= 130 * MIN);
}

// ── 与催办同口径: overdueStateOf 与 overdueDue 在「首次命中」上一致; 落过提醒后看板仍是超时 ──
{
  const s = room("adhoc:b", [A, B]);
  const d = ask(s, B, 0);
  const o = { remindMs: T.remindMs, groupMs: T.groupMs };
  for (const now of [59 * MIN, 60 * MIN, 130 * MIN]) {
    const hit = overdueDue(s, now, o).length > 0;
    assert.equal(overdueStateOf(s, s.duties.values().next().value!, now, o).overdue, hit, "now=" + now / MIN);
  }
  // holder 的最后一句是 progress: 重新计时
  say(s, { author: B, kind: "reply", re: [d.id], status: "progress", statusGiven: true, text: "在做" }, { now: 100 * MIN });
  assert.equal(overdueStateOf(s, [...s.duties.values()][0]!, 130 * MIN, o).overdue, false);
  // 查无此人 (known=false) 不超时
  assert.equal(overdueStateOf(s, [...s.duties.values()][0]!, 999 * MIN, o, () => false).overdue, false);
}

// ── 下游还开着: 上游不算超时 (只催叶子) ──
{
  const s = room("adhoc:c", [A, B, C]);
  const up = ask(s, B, 0);
  say(s, { author: B, kind: "ask", to: [C], text: "子件", for: up.id }, { now: 1 * MIN });
  const b = buildDutyBoard([s], {}, env(500 * MIN));
  assert.ok(!ids(b, "overdue").includes(up.id), "有未关子件的上游不进超时");
  assert.ok(ids(b, "open").includes(up.id));
  assert.equal(b.columns.overdue.total, 1, "子件自己超时");
}

// ── 时间范围: 已关的按开账或关账落在范围内收; 开着的不受限并标 carried ──
{
  const s = room("adhoc:d", [A, B]);
  const old = ask(s, B, 10 * MIN); close(s, old.id, "done", 20 * MIN);                   // 全在范围前
  const span = ask(s, B, 30 * MIN); close(s, span.id, "done", 300 * MIN);                // 开在范围前 → 关在范围内
  const inside = ask(s, B, 310 * MIN); close(s, inside.id, "done", 320 * MIN);           // 全在范围内
  const stillOpen = ask(s, B, 40 * MIN);                                                 // 开账早于范围, 仍开着
  const b = buildDutyBoard([s], { since: 200 * MIN, until: 400 * MIN }, env(401 * MIN));
  assert.deepEqual(ids(b, "done"), [inside.id, span.id].sort((x, y) => (x === inside.id ? -1 : 1) - (y === inside.id ? -1 : 1)), "最近关的在前; 范围前整段的不在");
  assert.ok(!ids(b, "done").includes(old.id));
  const open = [...b.columns.open.cards, ...b.columns.overdue.cards].find((x) => x.msg === stillOpen.id)!;
  assert.ok(open && open.carried === true, "开着的无论多久都在, 并标 carried");
  // until 是开区间: 关账恰在 until 的不算
  const b2 = buildDutyBoard([s], { since: 200 * MIN, until: 320 * MIN }, env(401 * MIN));
  assert.ok(ids(b2, "done").includes(inside.id), "开账 310 在范围内 → 仍收 (开账或关账任一在范围)");
  assert.equal(buildDutyBoard([s], { since: 321 * MIN }, env(401 * MIN)).columns.done.total, 0);
}

// ── 过滤: 当事人 / room / 频道 ──
{
  const s1 = room("adhoc:e1", [A, B, C]), s2 = room("adhoc:e2", [A, B, C]);
  const x = ask(s1, B), y = say(s2, { author: C, kind: "ask", to: [A], text: "反过来" }, { now: 0 });
  const h = say(s1, { author: U, kind: "say", text: "人话", origin: "inbound" }, { now: 0 });
  const b = buildDutyBoard([s1, s2], { who: whoOfRef(B.id)! }, env(10 * MIN));
  assert.deepEqual([...ids(b, "open")], [x.id], "B 只和 s1 的那条有关");
  assert.deepEqual(ids(buildDutyBoard([s1, s2], { who: whoOfRef(A.id)! }, env(10 * MIN)), "open").sort(), [x.id, y.id, h.id].filter((i) => i !== h.id).sort(), "A 是两条的 asker / holder");
  assert.deepEqual(ids(buildDutyBoard([s1, s2], { room: "adhoc:e2" }, env(10 * MIN)), "open"), [y.id]);
  const chEnv = env(10 * MIN, { channelOf: (r) => (r === "adhoc:e2" ? { channel: "T1", post: "p" } : undefined), channelName: () => "频道一" });
  const cb = buildDutyBoard([s1, s2], { channel: "T1" }, chEnv);
  assert.deepEqual(ids(cb, "open"), [y.id]);
  assert.deepEqual(cb.columns.open.cards[0]!.channel, { id: "T1", name: "频道一" });
  // 人话 duty (host 槽位的人话行) 也是一张卡, 但 join-req 不是
  assert.ok(whoOfRef("human:U1")!.kind === "human" && whoOfRef("uid:" + B.id)!.id === B.id);
}

// ── 限条数: total 是全量, cards 截断; 超过上限夹到 200 ──
{
  const s = room("adhoc:f", [A, B]);
  for (let i = 0; i < 5; i++) ask(s, B, i * MIN, "t" + i);
  const b = buildDutyBoard([s], { limit: 2 }, env(10 * MIN));
  assert.equal(b.columns.open.total, 5); assert.equal(b.columns.open.cards.length, 2);
  assert.deepEqual(b.columns.open.cards.map((c) => c.summary), ["t0", "t1"], "开着的: 开得最早在前");
  assert.equal(buildDutyBoard([s], { limit: 9999 }, env(10 * MIN)).columns.open.cards.length, 5);
}

// ── 题 / 交代摘要 / 材料: 卡片上的「派 → 交代」两段 ──
{
  const s = room("adhoc:t", [A, B]);
  const t = ask(s, B, 5 * MIN, "人在 a519e283.310 说 (你在 dm 里看不到, 原话): 「README 里的截图还要不要?」\n请摘掉再交代");
  const r = say(s, { author: B, kind: "reply", re: [t.id], status: "done", statusGiven: true, text: "已摘, commit 928a114 已推。\nARTIFACT: /tmp/a.png" }, { now: 9 * MIN });
  const open = ask(s, B, 10 * MIN, '{ "probe": "x", "readMs": 3 }');
  const b = buildDutyBoard([s], {}, env(20 * MIN));
  const done = b.columns.done.cards[0]!, live = b.columns.open.cards[0]!;
  assert.equal(done.title, "README 里的截图还要不要", "转述头剥掉, 取人说的第一句");
  assert.equal(done.closeMsg, r.id, "关账行 id (前端挂过程摘要用)");
  assert.equal(done.brief!.line, "已摘, commit 928a114 已推");
  assert.deepEqual(done.brief!.commits, ["928a114"]);
  assert.deepEqual(done.brief!.artifacts, ["/tmp/a.png"]);
  assert.equal(live.title, "数据 · probe, readMs");
  assert.equal(live.brief, undefined, "开着的账没有交代"); assert.equal(live.closeMsg, undefined);
  assert.equal(live.msg, open.id);
}

// ── 账的两端互指: 派活行说开着 / 已交代, 回复行说关了哪件事 ──
{
  const s = room("adhoc:m", [A, B, C]);
  const t = say(s, { author: A, kind: "task", to: [B, C], text: "查导出无响应。别的不动" }, { now: 5 * MIN });
  const r = say(s, { author: B, kind: "reply", re: [t.id], status: "done", statusGiven: true, text: "修了, commit abc1234" }, { now: 9 * MIN });
  const m = dutyMarksOf(s, names);
  const marks = m.asks.get(t.id)!;
  assert.equal(marks.length, 2, "一条消息派给两个人 = 两枚标");
  const bob = marks.find((x) => x.holderName === "bob")!, carol = marks.find((x) => x.holderName === "carol")!;
  assert.deepEqual([bob.open, bob.status, bob.closedAt, bob.closeMsg], [false, "done", 9 * MIN, r.id]);
  assert.deepEqual([carol.open, carol.status, carol.closeMsg], [true, undefined, undefined], "没交代的那个还开着");
  const c = m.closes.get(r.id)!;
  assert.equal(c.length, 1);
  assert.deepEqual([c[0]!.ask, c[0]!.title, c[0]!.askerName, c[0]!.holderName, c[0]!.status, c[0]!.commits], [t.id, "查导出无响应 别的不动", "alice", "bob", "done", ["abc1234"]]);
  assert.equal(m.closes.get(t.id), undefined); assert.equal(m.asks.get(r.id), undefined);
}

// ── 预筛: 有未决 duty 的 room 一律载; 其余看最后动静 ≥ cut; since=0 全载 ──
{
  const cut = loadCut(1000 * MIN, 1100 * MIN, 120 * MIN);
  assert.equal(cut, 980 * MIN, "min(since, now−groupMs)");
  assert.equal(loadCut(0, 1100 * MIN, 120 * MIN), 0);
  assert.equal(roomWorthLoading({ openDuties: 1, last: { at: 1 } }, cut), true);
  assert.equal(roomWorthLoading({ openDuties: 0, last: { at: 970 * MIN } }, cut), false);
  assert.equal(roomWorthLoading({ openDuties: 0, last: { at: 980 * MIN } }, cut), true);
  assert.equal(roomWorthLoading({ openDuties: 0 }, 0), true);
}

console.log("duty-board: ok");
