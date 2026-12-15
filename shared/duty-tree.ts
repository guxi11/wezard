// 进展树的纯函数 —— duty 卡片 → 「一件事」的森林 + 每张卡「卡在谁」的分类 + 陈年判据 (docs/evolve/progress-view.md 方案 A)。
//
// 不新增账本语义: 树边是 `Duty.for` (派生它的上一条 duty 的 msg id, 催办本来就在用), 状态是读时现算。
// `for` 不是每条 duty 都有 (只在 daemon 能无歧义补时才有): 没有 `for` / `for` 指向不在这批卡片里的 duty = 自成一根,
// 退化成平的看板而不是出错。陈年只是「读时折叠」的口径, 不会、也不该替人 canceled。
import type { BoardCard } from "./duty-board.js";
import type { Who } from "./room.js";
import { sameWho } from "./room.js";

/** 开着的账静默超过这么久 (或持有人已不在名册) 算陈年: 看板 / 树折叠, 泳道不再为它画「欠账闲着」。 */
export const STALE_MS = 24 * 3_600_000;

/** 持有人此刻的活体事实 (世界快照 `WorldFactWizard` 的子集)。 */
export interface HolderState {
  alive: boolean;
  busy: boolean;
  parked?: boolean;
  waiting?: readonly string[];
}

/** 一张卡此刻卡在谁身上 (或已不卡): 人 / 审批卡 / 没人在跑 (休眠 · 闲着) / 同伴 / 在跑 / 陈年 / 已交代 / 已放弃。 */
export type Blocker = "human" | "approval" | "cold" | "idle" | "peer" | "running" | "stale" | "done" | "dropped";

/** 汇总时取「最该被看到」的: 数字越小越靠前; 陈年只在没有别的开着的账时才显。 */
export const BLOCKER_RANK: Readonly<Record<Blocker, number>> = {
  human: 0, approval: 1, cold: 2, idle: 3, peer: 4, running: 5, stale: 6, done: 7, dropped: 8,
};
export const BLOCKERS: readonly Blocker[] = ["human", "approval", "cold", "idle", "peer", "running", "stale", "done", "dropped"];

type StaleFacts = Pick<BoardCard, "closedAt" | "idleMs">;

/** 陈年: 还开着, 且 (静默超过 staleMs, 或持有人是 wizard 却已不在名册)。已关的永远不陈年。 */
export const isStale = (c: StaleFacts, holderGone: boolean, staleMs: number = STALE_MS): boolean =>
  c.closedAt === undefined && (holderGone || (c.idleMs ?? 0) >= staleMs);

export interface BlockerFacts extends StaleFacts {
  closeStatus?: string;
  holder?: Who;
  asker: Who;
  /** holder 最近一条非终态 status (need / progress / error)。 */
  lastStatus?: string;
}

/** 这张卡此刻卡在谁身上。openChild = 它名下还挂着一条可催的未关子 duty (在等下游)。 */
export const blockerOf = (
  c: BlockerFacts, h: HolderState | undefined, o: { openChild?: boolean; holderGone?: boolean; staleMs?: number } = {},
): Blocker => {
  if (c.closedAt !== undefined) return c.closeStatus === "done" ? "done" : "dropped";
  if (o.staleMs !== undefined && isStale(c, !!o.holderGone, o.staleMs)) return "stale";
  if (c.holder?.kind === "human") return "human";
  if (h?.parked || h?.waiting?.length) return "approval";
  if (h?.busy) return "running";
  if (c.lastStatus === "need") return c.asker.kind === "human" ? "human" : "peer";   // 它反问了, 球在提问者手里
  if (o.openChild) return "peer";
  return h?.alive ? "idle" : "cold";
};

export interface TreeNode {
  card: BoardCard;
  children: TreeNode[];
  /** 子树汇总: 取最该被看到的那个 blocker (含自己)。 */
  summary: Blocker;
  /** 后代 (不含自己) 总数 / 已关 (done + dropped) 数。 */
  descendants: number;
  closed: number;
}

export interface DutyTree {
  roots: TreeNode[];
  /** 满足过滤的树的总数 (roots 可能被 limit 截断)。 */
  total: number;
  /** 满足过滤的树里的全部卡片按 blocker 计数 (顶部 chip; 与屏上的范围一致, 不受 limit 截断)。 */
  counts: Record<Blocker, number>;
}

const MAX_DEPTH = 8;

const isClosed = (b: Blocker): boolean => b === "done" || b === "dropped";

const worse = (a: Blocker, b: Blocker): Blocker => (BLOCKER_RANK[b] < BLOCKER_RANK[a] ? b : a);

const nodeOf = (card: BoardCard, children: TreeNode[]): TreeNode => ({
  card, children,
  summary: children.reduce<Blocker>((acc, c) => worse(acc, c.summary), card.blocker),
  descendants: children.reduce((n, c) => n + 1 + c.descendants, 0),
  closed: children.reduce((n, c) => n + (isClosed(c.card.blocker) ? 1 : 0) + c.closed, 0),
});

const nodes = (n: TreeNode): TreeNode[] => [n, ...n.children.flatMap(nodes)];

/** 把一批卡片按 `for` 串成森林。parent = msg 等于 child.for 的卡; 同一条消息派给多人 (多张卡同 msg) 时取持有人就是 child 的 asker 的那张。
 *  keep: 只留「子树里至少有一张它认的卡」的树 (「仅我相关」过滤: 整棵树都给, 不把我相关的那条从上下文里剪出来)。 */
export const buildDutyTree = (cards: readonly BoardCard[], keep: (c: BoardCard) => boolean = () => true, limit = 60): DutyTree => {
  const byMsg = new Map<string, BoardCard[]>();
  cards.forEach((c) => byMsg.set(c.msg, [...(byMsg.get(c.msg) ?? []), c]));
  const parentOf = (c: BoardCard): BoardCard | undefined => {
    const ps = (c.for ? byMsg.get(c.for) ?? [] : []).filter((p) => p !== c);
    return ps.find((p) => p.holder && sameWho(p.holder, c.asker)) ?? ps[0];
  };
  const parents = new Map(cards.flatMap((c) => { const p = parentOf(c); return p ? [[c, p] as const] : []; }));
  const kids = cards.reduce((m, c) => { const p = parents.get(c); return p ? m.set(p, [...(m.get(p) ?? []), c]) : m; }, new Map<BoardCard, BoardCard[]>());
  const placed = new Set<BoardCard>();
  const build = (c: BoardCard, depth: number): TreeNode => {
    placed.add(c);
    const sub = depth >= MAX_DEPTH ? [] : (kids.get(c) ?? []).filter((k) => !placed.has(k)).sort((a, b) => a.openedAt - b.openedAt).map((k) => build(k, depth + 1));
    return nodeOf(c, sub);
  };
  const tops = cards.filter((c) => !parents.has(c)).map((c) => build(c, 0));
  // `for` 成环的孤岛没有根: 每个未落位的卡自成一根, 不丢账。
  const islands = cards.reduce<TreeNode[]>((acc, c) => (placed.has(c) ? acc : [...acc, build(c, 0)]), []);
  const forest = [...tops, ...islands].filter((r) => nodes(r).some((n) => keep(n.card)));
  const newest = (n: TreeNode): number => Math.max(...nodes(n).map((x) => x.card.closedAt ?? x.card.openedAt));
  const sorted = [...forest].sort((a, b) => BLOCKER_RANK[a.summary] - BLOCKER_RANK[b.summary] || newest(b) - newest(a));
  const shown = forest.flatMap(nodes);
  const counts = BLOCKERS.reduce((m, b) => ({ ...m, [b]: shown.filter((x) => x.card.blocker === b).length }), {} as Record<Blocker, number>);
  return { roots: sorted.slice(0, limit), total: sorted.length, counts };
};
