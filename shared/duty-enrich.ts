// 把「做」这一段补到账上 —— 账本只记 说了什么 / 谁欠谁, 「怎么做的」在 turn 记录里。
// 这一层是两边的接缝: 纯函数 + 注入的读口 (按消息找 turn / 取 turn 摘要), 不碰存储, 路由只管把读口接上。
//   decorateMsgs  房 / wizard 页的消息: 派活行挂「开着 / 已交代」, 回复行挂「交代了哪件事」, 有 turn 的挂过程摘要
//   enrichBoard   看板的卡片: 已关的挂关账那一轮的摘要, 在跑的挂「正在: …」
// 抓不到 turn (老记录 / 没有 turn 的后端) = 不挂, 前端退回现状。
import type { BoardCard, DutyBoard } from "./duty-board.js";
import type { DutyTree, TreeNode } from "./duty-tree.js";
import { dutyMarksOf, toRoomMsg, type CloseMark, type DutyMark, type RoomMsg } from "./room-view.js";
import { holderOf, rowText, sameWho, type MsgRow, type RenderNames, type RoomState, type Who } from "./room.js";
import { dutyTitle } from "./duty-title.js";
import type { LiveLine } from "./turn-digest.js";

export interface TurnReader {
  /** 一条账本消息是哪一轮写的 (见 chat-http turnLinker); 认不出 = undefined。 */
  turnOf: (m: RoomMsg) => string | undefined;
  /** 一轮的摘要行; 空串 = 没有可说的。 */
  digestOf: (turnId: string) => string;
  /** 某 wizard (uid) 此刻最近一轮的「正在做」; 没有 = undefined。 */
  liveOf: (uid: string) => { line: LiveLine; dg: string } | undefined;
}

export interface MsgExtras { duties?: DutyMark[]; closed?: CloseMark[]; dg?: string }

/** 按 room 懒算标 (一个 wizard 页的消息横跨很多 room, 不为没出现的 room 付账)。 */
export const msgDecorator = (states: readonly RoomState[], n: RenderNames) => {
  const byRoom = new Map(states.map((s) => [s.id, s] as const));
  const memo = new Map<string, ReturnType<typeof dutyMarksOf>>();
  const marks = (room: string): ReturnType<typeof dutyMarksOf> => {
    const hit = memo.get(room);
    if (hit) return hit;
    const s = byRoom.get(room);
    const m = s ? dutyMarksOf(s, n) : { asks: new Map<string, DutyMark[]>(), closes: new Map<string, CloseMark[]>() };
    memo.set(room, m);
    return m;
  };
  return (digestOf: (turn: string) => string) => <M extends RoomMsg & { turn?: string }>(m: M): M & MsgExtras => {
    const mk = marks(m.room);
    const a = mk.asks.get(m.id), c = mk.closes.get(m.id);
    const dg = m.turn ? digestOf(m.turn) : "";
    return { ...m, ...(a ? { duties: a } : {}), ...(c ? { closed: c } : {}), ...(dg ? { dg } : {}) };
  };
};

const nodesOf = (t: DutyTree | undefined): BoardCard[] => {
  const walk = (x: TreeNode): BoardCard[] => [x.card, ...x.children.flatMap(walk)];
  return (t?.roots ?? []).flatMap(walk);
};

/** 看板卡片补「做」。卡片对象在列与树里是同一份, 就地补 (调用方是路由边界, 刚建完的回包)。 */
export const enrichBoard = (board: DutyBoard, states: readonly RoomState[], n: RenderNames, rd: TurnReader): DutyBoard => {
  const byRoom = new Map(states.map((s) => [s.id, s] as const));
  const cards = new Set<BoardCard>([...Object.values(board.columns).flatMap((c) => c.cards), ...nodesOf(board.tree)]);
  const rowOf = (c: BoardCard): MsgRow | undefined => (c.closeMsg ? byRoom.get(c.room)?.byId.get(c.closeMsg) : undefined);
  for (const c of cards) {
    const row = rowOf(c);
    const turn = row ? rd.turnOf(toRoomMsg(row, n)) : undefined;
    const dg = turn ? rd.digestOf(turn) : "";
    if (dg) c.dg = dg;
    if (c.blocker === "running" && c.holder?.kind === "wizard") {
      const live = rd.liveOf(c.holder.id);
      if (live) { c.live = live.line; if (live.dg) c.dg = live.dg; }
    }
  }
  return board;
};

// ── wizard 名片: 欠谁 / 谁欠我 ──────────────────────────────────────────

export interface DebtItem { msg: string; room: string; roomLabel: string; title: string; other: string; kind: string; at: number }
export interface Debts { owes: DebtItem[]; owesTotal: number; owed: DebtItem[]; owedTotal: number }
export const DEBT_MAX = 6;

/** 这个 wizard 此刻开着的账: 它欠别人的 (它是处理人) 与别人欠它的 (它是提问方); 最老的在前, 各截 DEBT_MAX 条。 */
export const debtsOf = (states: readonly RoomState[], uid: string, n: RenderNames): Debts => {
  const me = { kind: "wizard" as const, id: uid };
  const all = states.flatMap((s) => [...s.duties.values()]
    .filter((d) => !d.closed && d.kind !== "join-req")
    .map((d) => ({ s, d, holder: holderOf(s, d) })));
  const item = (x: (typeof all)[number], other: Who | undefined): DebtItem => {
    const asked = x.s.byId.get(x.d.msg);
    return {
      msg: x.d.msg, room: x.s.id, roomLabel: n.roomLabel(x.s.id), kind: x.d.kind, at: x.d.at,
      title: (asked ? dutyTitle(rowText(asked)) : "") || "(无正文)", other: other ? n.nameOf(other) : "",
    };
  };
  const byAge = (a: DebtItem, b: DebtItem): number => a.at - b.at;
  const owes = all.filter((x) => x.holder && sameWho(x.holder, me)).map((x) => item(x, x.d.asker)).sort(byAge);
  const owed = all.filter((x) => sameWho(x.d.asker, me)).map((x) => item(x, x.holder)).sort(byAge);
  return { owes: owes.slice(0, DEBT_MAX), owesTotal: owes.length, owed: owed.slice(0, DEBT_MAX), owedTotal: owed.length };
};
