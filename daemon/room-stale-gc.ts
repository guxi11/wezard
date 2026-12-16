// 陈旧 duty 的批量收账 (受支持的写入口; 判定在 shared/room-stale.ts)。
//
// 为什么不是「让处理人自己关」: 一次几十条, 逐人唤醒得不偿失; 也不该直写 state/rooms/*.jsonl
// (2026-12-07 两次尝试都死在 CLI 对工作区外写入的分类器上, 而且那本来就绕开了 hub)。
// 这里和 room_duty_cancel 走同一个写入口: daemon 经 hub.append 落一条 canceled reply (过 judge,
// 触发 onClosed 对账), 区别只是判据是批量的、且 silent —— 不唤醒任何处理人 (那会把几十个 pane 起一遍)。
//
// 人问的账被收掉时, 在同一 room 再落一条 system 行 (sys 同为 stale-gc, re 指向那条 ask),
// 让人知道「这问没人在做, 已经关了」; 绑定 room 里两行都会镜像进企微。
//
// 默认只给显式调用 (CLI `wezard rooms gc [--run]` / POST /rooms/stale-gc, dry-run 默认);
// rooms.staleGc.autoRunMin > 0 时 daemon 按看门狗节拍定时兜底跑一轮 (dryRun:false, 仍跳过正忙 holder),
// 让没人记得手动清时的僵尸账也有出口。
import type { Logger } from "pino";
import { DAEMON, type Draft, type JudgeCtx, type RoomState, type Verdict, type Who } from "../shared/room.js";
import { buildClosedDone, buildDescendantActivity, buildOpenChildDuties } from "../shared/room-overdue.js";
import { staleDutyDue } from "../shared/room-stale.js";

export interface StaleGcDeps {
  log?: Logger;
  now: () => number;
  /** 分钟; 每轮现读。minIdleMin 0 = 关 (整条通路停用); humanWaitMin 是「人问的账」的下限。 */
  thresholds: () => { minIdleMin: number; humanWaitMin: number };
  rooms: () => readonly string[];
  stateOf: (room: string) => RoomState | undefined;
  append: (room: string, d: Draft, extra?: Partial<JudgeCtx>, opts?: { noMirror?: boolean }) => Verdict;
  wizardOf: (uid: string) => { name: string } | undefined;
  nameOf: (w: Who) => string;
  /** plan id → 还活着 (active / paused)。plans store 不健康时应返回 true (fail closed)。 */
  planActive: (planId: string) => boolean;
  /** 处理人此刻正忙 (跑着这一轮 / 停在审批卡): 默认跳过, 不关一个正在被干的活。 */
  isBusy?: (uid: string) => Promise<boolean> | boolean;
  /** 引导化身 / 未绑定幽灵房: 它的账不走 GC (收了会唤醒引导重问)。缺省 = 不豁免。 */
  quietWizard?: (uid: string, room: string) => boolean;
}

export interface StaleGcItem { room: string; msg: string; holder: string; asker: string; kind: string; idleMin: number; reason: string }
export interface StaleGcSkipped extends StaleGcItem { why: string }

export interface StaleGcOpts {
  /** true = 只列候选不写账 (缺省)。 */
  dryRun?: boolean;
  /** 只处理这些 room (缺省 = 全部)。 */
  ids?: readonly string[];
  /** 一条一条来, 上限保护 (缺省 200)。 */
  maxPerRun?: number;
  /** 连正忙的 holder 也收 (停在审批卡 / 长回合中途也算忙)。 */
  includeBusy?: boolean;
  /** 一次性覆盖阈值 (分钟; 缺省读配置)。 */
  minIdleMin?: number;
  humanWaitMin?: number;
}

export interface StaleGcResult {
  ok: boolean;
  reason?: string;
  dryRun: boolean;
  off?: boolean;
  candidates: number;
  closed: number;
  list: StaleGcItem[];
  skipped: StaleGcSkipped[];
}

/** 定时兜底是否该跑一轮: autoRunMin ≤ 0 = 关; 距上次跑满 autoRunMin 分钟才跑。 */
export const staleGcAutoDue = (lastAt: number, now: number, autoRunMin: number): boolean =>
  autoRunMin > 0 && now - lastAt >= autoRunMin * 60_000;

const mins = (ms: number): number => Math.max(1, Math.round(ms / 60_000));
const span = (ms: number): string => (ms >= 86_400_000 ? (ms / 86_400_000).toFixed(1) + " 天" : mins(ms) + " 分钟");

export const createStaleGc = (p: StaleGcDeps): { run: (o?: StaleGcOpts) => Promise<StaleGcResult> } => {
  let running = false;
  const run = async (o: StaleGcOpts = {}): Promise<StaleGcResult> => {
    const dryRun = o.dryRun !== false;
    const cfgTh = p.thresholds();
    const c = { minIdleMin: o.minIdleMin ?? cfgTh.minIdleMin, humanWaitMin: o.humanWaitMin ?? cfgTh.humanWaitMin };
    const empty = (reason?: string): StaleGcResult => ({ ok: !reason || dryRun, ...(reason ? { reason } : {}), dryRun, candidates: 0, closed: 0, list: [], skipped: [] });
    if (c.minIdleMin <= 0) return { ...empty(), off: true };
    if (running) return empty("上一轮清理还没跑完");
    running = true;
    try {
      const now = p.now();
      const states = p.rooms().flatMap((room): Array<[string, RoomState]> => {
        try { const s = p.stateOf(room); return s ? [[room, s]] : []; } catch { return []; } // 坏 room 跳过
      }).filter(([room]) => !o.ids?.length || o.ids.includes(room));
      const all = states.map(([, s]) => s);
      const known = (uid: string): boolean => !!p.wizardOf(uid);
      const ctx = {
        descendant: buildDescendantActivity(all),
        openChild: buildOpenChildDuties(all, known),
        closedDone: buildClosedDone(all),
        planActive: p.planActive,
        ...(p.quietWizard ? { quietWizard: p.quietWizard } : {}),
      };
      const th = { minIdleMs: c.minIdleMin * 60_000, humanWaitMs: c.humanWaitMin * 60_000 };
      const hits = states.flatMap(([room, s]) => staleDutyDue(s, now, th, ctx).map((h) => ({ room, s, ...h })));
      const holderName = (h: { holder?: Who }): string => (h.holder ? p.nameOf(h.holder) : "(本 room 无 host)");
      const list: StaleGcItem[] = hits.map((h) => ({
        room: h.room, msg: h.duty.msg, holder: holderName(h), asker: p.nameOf(h.duty.asker),
        kind: h.duty.kind, idleMin: mins(h.idleMs), reason: h.reason,
      }));
      if (dryRun) return { ok: true, dryRun, candidates: hits.length, closed: 0, list, skipped: [] };
      const skipped: StaleGcSkipped[] = [];
      let closed = 0;
      const busyCache = new Map<string, boolean>();
      const busyOf = async (uid: string): Promise<boolean> => {
        if (!p.isBusy) return false;
        const hit = busyCache.get(uid);
        if (hit !== undefined) return hit;
        let b = false;
        try { b = await p.isBusy(uid); } catch { b = true; } // 探不出来就当忙: 宁可这一轮不关
        busyCache.set(uid, b);
        return b;
      };
      const items = hits.slice(0, Math.max(1, o.maxPerRun ?? 200));
      for (const h of items) {
        const item: StaleGcItem = { room: h.room, msg: h.duty.msg, holder: holderName(h), asker: p.nameOf(h.duty.asker), kind: h.duty.kind, idleMin: mins(h.idleMs), reason: h.reason };
        if (!o.includeBusy && h.holder?.kind === "wizard" && await busyOf(h.holder.id)) {
          skipped.push({ ...item, why: "处理人正忙 (跑着这一轮 / 停在审批卡), 加 includeBusy 才收" });
          continue;
        }
        const text = "[wezard] 清理停滞的账: " + item.holder + " 名下 " + item.asker + " 的 " + item.kind
          + " (" + h.duty.msg + ") 已 " + span(h.idleMs) + " 没有活动, 由清理流程关闭; 还需要就重新问一次。";
        let v: Verdict;
        try {
          // noMirror: 这是账本事实, 不是给群里的话 —— 「不通知处理人」也包括不让它变成一条群消息。
          v = p.append(h.room, {
            author: DAEMON, kind: "reply", re: [h.duty.msg], status: "canceled", statusGiven: true,
            origin: "daemon", sys: "stale-gc", text,
          }, { silent: true }, { noMirror: true });
        } catch (e) {
          skipped.push({ ...item, why: "写入抛错: " + (e as Error).message });
          continue;
        }
        if (!v.ok) { skipped.push({ ...item, why: v.reason }); continue; }
        closed++;
        // 人问的账: 同 room 一条 system 行说清「已清」(re 指向同一 ask; 已有即不重复)。这条要镜像出去 ——
        // 人才是唯一该知道「这问没人做、已经关了」的一方。
        if (h.duty.asker.kind === "human") {
          const has = h.s.msgs.some((m) => m.sys === "stale-gc" && m.kind === "system" && (m.re ?? []).includes(h.duty.msg));
          if (!has) {
            p.append(h.room, {
              author: DAEMON, kind: "system", origin: "daemon", sys: "stale-gc", re: [h.duty.msg],
              text: "[wezard] 已清理停滞的账 " + h.duty.msg + ": 这条 " + item.kind + " 开了 " + span(h.idleMs)
                + " 一直没人处理 (处理人 " + item.holder + "), 已经关掉; 还需要的话再问一次。",
            });
          }
        }
      }
      if (closed || skipped.length) p.log?.info({ closed, skipped: skipped.length, candidates: hits.length, includeBusy: !!o.includeBusy }, "room: stale-gc 收账");
      return { ok: true, dryRun: false, candidates: hits.length, closed, list, skipped };
    } finally { running = false; }
  };
  return { run };
};
