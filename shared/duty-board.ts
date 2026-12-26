// duty 看板的读模型 —— 房账本 duty 事实 → 四列卡片 (rolepage 的「看板」视图)。
//
// 纯函数, 无 IO, 不新增账本语义: 一张卡 = 账本里的一条 duty (`RoomState.duties`, join-req 不算活),
// 列只是读时对它的归类:
//   open     开着, 没到超时
//   overdue  开着且超时 —— 口径就是 daemon 催办的那套 (shared/room-overdue.ts `overdueStateOf`)
//   done     以 done 关账
//   dropped  以 canceled / passed 关账 (没做, 不算交付)
//   stale    陈年: 开着, 静默超过 env.staleMs 或持有人已不在名册 (读时折叠, 不改账; 没给 staleMs 就没有这一列)
// 时间范围按「开账或关账落在范围内」收已关的; 开着的 (含超时) 无论多久都在, 开账早于范围起点的标 carried。
// 调用方只喂「已载入的 room 状态」: 冷归档 room 不在其中 (本层从不触发归档恢复)。
import {
  holderOf, rowText, sameWho, type Duty, type MsgRow, type RenderNames, type RoomState, type Who,
} from "./room.js";
import {
  buildClosedDone, buildDescendantActivity, buildOpenChildDuties, overdueStateOf, type OverdueThresholds,
} from "./room-overdue.js";
import { closersOf, dutySummary, type ChannelOf } from "./room-view.js";
import { closeBrief, dutyTitle, type CloseBrief } from "./duty-title.js";
import type { LiveLine } from "./turn-digest.js";
import { blockerOf, buildDutyTree, type Blocker, type DutyTree, type HolderState } from "./duty-tree.js";

export type BoardColumn = "open" | "overdue" | "done" | "dropped" | "stale";
export const BOARD_COLUMNS: readonly BoardColumn[] = ["overdue", "open", "done", "dropped", "stale"];

export interface BoardCard {
  key: string;
  /** 开这条账的那一行 (点卡片跳到它)。 */
  msg: string;
  seq: number;
  room: string;
  roomLabel: string;
  channel?: { id: string; name: string };
  kind: Duty["kind"];
  column: BoardColumn;
  asker: Who;
  askerName: string;
  holder?: Who;
  holderName: string;
  summary: string;
  /** 题: 派活正文的第一句话 (剥掉转述头, JSON 折成「数据 · 键」); summary 仍是正文头, 给成员栏等老读者用。 */
  title: string;
  /** 派活时带的材料: 附件个数 / 要等的前置账个数 (只记个数, 点进去看原行)。 */
  files?: number;
  after?: number;
  /** 已关的账: 关账那一行 (id 给前端挂过程摘要) 与它说了什么 (第一句 / commit / ARTIFACT)。 */
  closeMsg?: string;
  brief?: CloseBrief;
  /** 「做」: 关账那一轮的过程摘要 (已关); 在跑的账是此刻这一轮到目前为止的摘要。由路由按 turn 记录补 (enrichBoard), 本层不碰 turn。 */
  dg?: string;
  /** 在跑的账此刻在做什么 (持有人最近一次工具调用)。同上, 只在 blocker=running 时有。 */
  live?: LiveLine;
  /** 血缘 / 计划: 账本上本来就有的两个字段, 原样透传 (树靠 for 串, planId 只是记录)。 */
  for?: string;
  planId?: string;
  /** 此刻卡在谁身上 (见 duty-tree.ts blockerOf)。 */
  blocker: Blocker;
  openedAt: number;
  /** 已关: 关账时刻与 status。 */
  closedAt?: number;
  closeStatus?: string;
  /** 开着的: 距最后一次活动多久 (overdue 的依据)。 */
  idleMs?: number;
  /** 开账早于范围起点, 只因还开着才在 (开着的不受时间范围约束)。 */
  carried?: true;
}

export interface BoardQuery {
  since?: number;
  until?: number;
  /** 只看这个人相关的 (asker 或 holder)。 */
  who?: Who;
  room?: string;
  channel?: string;
  /** 每列最多多少张 (总数另给)。 */
  limit?: number;
  /** 要不要同时给进展树 (树不受 limit 约束, 但最多 treeLimit 棵)。 */
  tree?: boolean;
  treeLimit?: number;
}

export interface BoardColumnView { total: number; cards: BoardCard[] }
export interface DutyBoard {
  since: number;
  until: number;
  columns: Record<BoardColumn, BoardColumnView>;
  /** q.tree 时才有: 同一批账按 `for` 串成的森林 (q.who 时只留与这个人相关的整棵树)。 */
  tree?: DutyTree;
}

export const BOARD_LIMIT_DEFAULT = 30;
export const BOARD_LIMIT_MAX = 200;

export interface BoardEnv {
  names: RenderNames;
  now: number;
  thresholds: OverdueThresholds;
  /** wizard uid 在名册上认不认得 (与催办同口径: 查无此人不算超时)。 */
  known?: (uid: string) => boolean;
  channelOf?: ChannelOf;
  channelName?: (channelId: string) => string;
  /** 持有人此刻的活体事实 (blocker 分类用); 缺省 = 都当作「不在」。 */
  holderState?: (uid: string) => HolderState | undefined;
  /** 陈年阈值; 缺省 = 不分陈年。 */
  staleMs?: number;
}

const closedColumn = (d: Duty): BoardColumn => (d.closed?.status === "done" ? "done" : "dropped");

const inRange = (t: number, since: number, until: number): boolean => t >= since && t < until;

const touchesWho = (s: RoomState, d: Duty, who: Who): boolean =>
  sameWho(d.asker, who) || sameWho(holderOf(s, d), who);

/** 一个 room 的 duty 该不该进这张看板 (范围 / 频道; join-req 与 daemon 自己开的账不算)。
 *  当事人 (q.who) 不在这里过滤: 树要整棵给, 只有出列卡片时才按它收。 */
const wanted = (s: RoomState, d: Duty, q: BoardQuery, since: number, until: number, env: BoardEnv): boolean =>
  d.kind !== "join-req"
  && (!q.channel || env.channelOf?.(s.id)?.channel === q.channel)
  && (d.closed ? inRange(d.at, since, until) || inRange(d.closed.at, since, until) : true);

export const buildDutyBoard = (states: readonly RoomState[], q: BoardQuery, env: BoardEnv): DutyBoard => {
  const since = q.since ?? 0;
  const until = q.until ?? Infinity;
  const limit = Math.max(1, Math.min(q.limit ?? BOARD_LIMIT_DEFAULT, BOARD_LIMIT_MAX));
  const scoped = q.room ? states.filter((s) => s.id === q.room) : states;
  // 跨 room 的催办索引 (子件 / 血缘) 要看全体已载入的 room, 与 daemon 扫描同一口径; 过滤只作用在出卡上。
  const descendant = buildDescendantActivity(states);
  const openChild = buildOpenChildDuties(states, env.known);
  const closedDone = buildClosedDone(states);
  const closers = new Map<RoomState, Map<string, MsgRow>>();
  const closerOf = (s: RoomState, d: Duty): MsgRow | undefined => {
    const idx = closers.get(s) ?? closersOf(s);
    closers.set(s, idx);
    return idx.get(d.key);
  };
  const cardOf = (s: RoomState, d: Duty): BoardCard => {
    const holder = holderOf(s, d);
    const ch = env.channelOf?.(s.id);
    const open = !d.closed;
    const st = open ? overdueStateOf(s, d, env.now, env.thresholds, env.known, descendant, openChild, closedDone) : undefined;
    // 持有人是 wizard 却不在名册 (known 说不认得) = 没人能接这条账, 与催办「查无此人不催」同源, 在这里归陈年。
    const gone = open && holder?.kind === "wizard" && !!env.known && !env.known(holder.id);
    const facts = {
      ...(d.closed ? { closedAt: d.closed.at, closeStatus: d.closed.status } : { idleMs: st!.idleMs }),
      asker: d.asker, ...(holder ? { holder } : {}), ...(d.last ? { lastStatus: d.last.status } : {}),
    };
    const blocker = blockerOf(facts, holder?.kind === "wizard" ? env.holderState?.(holder.id) : undefined, { openChild: open && openChild(d.msg), holderGone: gone, staleMs: env.staleMs });
    const asked = s.byId.get(d.msg);
    const closer = d.closed ? closerOf(s, d) : undefined;
    return {
      key: d.key, msg: d.msg, seq: d.seq, room: s.id, roomLabel: env.names.roomLabel(s.id),
      ...(ch ? { channel: { id: ch.channel, name: env.channelName?.(ch.channel) ?? env.names.roomLabel("chat:" + ch.channel) } } : {}),
      kind: d.kind,
      column: open ? (blocker === "stale" ? "stale" : st!.overdue ? "overdue" : "open") : closedColumn(d),
      asker: d.asker, askerName: env.names.nameOf(d.asker),
      ...(holder ? { holder } : {}), holderName: holder ? env.names.nameOf(holder) : "",
      summary: dutySummary(s, d),
      title: asked ? dutyTitle(rowText(asked)) || dutySummary(s, d) : dutySummary(s, d),
      ...(asked?.files?.length ? { files: asked.files.length } : {}),
      ...(d.after?.length ? { after: d.after.length } : {}),
      ...(closer ? { closeMsg: closer.id, brief: closeBrief(rowText(closer)) } : {}),
      ...(d.for ? { for: d.for } : {}),
      ...(d.planId ? { planId: d.planId } : {}),
      blocker,
      openedAt: d.at,
      ...(d.closed ? { closedAt: d.closed.at, closeStatus: d.closed.status } : { idleMs: st!.idleMs }),
      ...(open && d.at < since ? { carried: true as const } : {}),
    };
  };
  const all = scoped.flatMap((s) => [...s.duties.values()].filter((d) => wanted(s, d, q, since, until, env)).map((d) => ({ card: cardOf(s, d), mine: !q.who || touchesWho(s, d, q.who) })));
  const cards = all.filter((x) => x.mine).map((x) => x.card);
  const mine = new Set(cards);
  // 各列排序: 超时 = 最久没动静在前; 开着 = 开得最早在前; 已关 = 最近关的在前。
  const order: Record<BoardColumn, (a: BoardCard, b: BoardCard) => number> = {
    overdue: (a, b) => (b.idleMs ?? 0) - (a.idleMs ?? 0),
    open: (a, b) => a.openedAt - b.openedAt,
    done: (a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0),
    dropped: (a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0),
    stale: (a, b) => (b.idleMs ?? 0) - (a.idleMs ?? 0),
  };
  const tie = (a: BoardCard, b: BoardCard): number => (a.room < b.room ? -1 : a.room > b.room ? 1 : 0) || a.seq - b.seq;
  const column = (c: BoardColumn): BoardColumnView => {
    const inCol = cards.filter((x) => x.column === c).sort((a, b) => order[c](a, b) || tie(a, b));
    return { total: inCol.length, cards: inCol.slice(0, limit) };
  };
  return {
    since, until: Number.isFinite(until) ? until : 0,
    columns: { overdue: column("overdue"), open: column("open"), done: column("done"), dropped: column("dropped"), stale: column("stale") },
    ...(q.tree ? { tree: buildDutyTree(all.map((x) => x.card), (c) => mine.has(c), Math.max(1, Math.min(q.treeLimit ?? 60, 200))) } : {}),
  };
};

/** 哪些 room 值得载入 (调用方用快照里的轻状态预筛, 冷 room 不必解析账本):
 *  有未决 duty 的 room 一律要 (开着的不受范围约束); 其余只要最后动静够新。
 *  cut = min(范围起点, now − groupMs): 更老的 room 既出不了已关卡片, 也改不了任何一条超时判定
 *  (它里面的活动距今已超过 groupMs, 两级阈值都早已满足)。since = 0 (全部) 就是全载。 */
export const loadCut = (since: number, now: number, groupMs: number): number =>
  since > 0 ? Math.min(since, now - Math.max(0, groupMs)) : 0;

export const roomWorthLoading = (r: { openDuties: number; last?: { at: number } }, cut: number): boolean =>
  cut <= 0 || r.openDuties > 0 || (r.last?.at ?? 0) >= cut;

/** 为 who 解析 (wizard uid / human:<id>) —— 路由与测试共用。 */
export const whoOfRef = (ref: string): Who | undefined =>
  !ref ? undefined : ref.startsWith("human:") ? { kind: "human", id: ref.slice(6) } : { kind: "wizard", id: ref.replace(/^uid:/, "") };
