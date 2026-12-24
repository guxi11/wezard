// duty 逾期扫描: 把 shared/room-overdue 的判定落成账本行 (全经 hub.append, 过 judge)。
//   remind → trigger 行唤醒处理人 (hub 的 scanOwed 认 trigger 的 re, 它必须交代);
//   group  → 逾期 room 里记一行 system (去重用), 非绑定 room 再往处理人 (退到提问者) 的 home 群
//            写一行 system 让人看见。两条都不带 to: wakeTargets 对 system 行不唤醒任何人。
//   人名下的 duty (wizard 的 need / 点名人的 ask): 叫不醒人, 只有 group 一级 —— 话直接对人说「⏰ 第 k 次:
//   人 有一条 .wizard 的提问 N 分钟没回」; 到 groupMs 落第 1 行, 之后间隔按 backoff 翻倍再落, 最多
//   humanMaxReminds 次 (人 / 提问者一句新话即清零), 每行标第几次, 最后一次写明「之后不再提醒」。
//   处理人正忙 (跑着这一轮 / 停在审批框上) 就这一轮不催: 提醒要贴进它的会话, 忙时的提醒只会排队变味。
//   球在别处 (holder 最后一句是 need 且对方还没回 / 前置 after 未满足) 不发 remind, group 照旧;
//   催了 maxReminds 次只换来 progress → 不再唤醒, 落一次 group「球可能不在 .X 手里」, 间隔按 backoff 翻倍。
//   下游还挂着未关的 duty 时先催下游 (递归式, 只催叶子), 下游都关了才催上游。
// 不自动 canceled —— 完成只认显式关账。
import type { Logger } from "pino";
import { baseOfKey } from "../shared/session-label.js";
import { DAEMON, isBoundRoom, type Draft, type JudgeCtx, type RoomState, type Verdict, type Who } from "../shared/room.js";
import { buildClosedDone, buildDescendantActivity, buildOpenChildDuties, groupSysOf, overdueDue, parkedOverdue, zombieSysOf, type OverdueHit, STATUS_GUIDE, SYS_OVERDUE_GROUP, SYS_OVERDUE_REMIND } from "../shared/room-overdue.js";
import { overdueOwnerRoom } from "../shared/external.js";

export interface OverdueDeps {
  log?: Logger;
  now: () => number;
  /** 分钟; 0 = 关该级。每次扫描现读 (hot)。 */
  thresholds: () => { remindMin: number; groupMin: number; backoff?: number; maxReminds?: number; humanMaxReminds?: number; humanCloseMin?: number; zombieMin?: number };
  rooms: () => readonly string[];
  stateOf: (room: string) => RoomState | undefined;
  append: (room: string, d: Draft, extra?: Partial<JudgeCtx>) => Verdict;
  wizardOf: (uid: string) => { target: string; name: string } | undefined;
  nameOf: (w: Who) => string;
  roomLabel: (room: string) => string;
  /** 提问者是外部调用方 (ext:<名>) → 它的名字与 owner (归属 room id): 升级行改发 owner room,
   *  不发接待 wizard 的 home。缺省 = 没有外部调用方。 */
  externalOf?: (w: Who) => { name: string; owner: string } | undefined;
  /** 处理人这一轮还在跑 / 停在审批框上 (isBusy 把 parked 也算忙): 忙就不催, 等它闲下来。
   *  缺省 = 都不忙 (单测 / 只读部署)。 */
  isBusy?: (uid: string) => Promise<boolean> | boolean;
  /** 处理人停在审批卡上 (等人点卡): 它不是「在干活」, 却因为算忙而被逾期扫描整条跳过 ——
   *  一张卡挂一天也永远不会有任何提醒。这类 holder 由 parkedOverdue 补一次 group 行 (不唤醒)。 */
  isParked?: (uid: string) => Promise<boolean> | boolean;
  /** 处理人与提问者都没有 home 群时的回落 (= cfg.defaultChat): 非绑定 room 的升级行发这里,
   *  否则人永远看不见。缺省 = 只记账本。 */
  defaultChat?: () => string;
  /** 引导化身 / 未绑定幽灵房里的 wizard: 不催、不收账 (收了会唤醒引导重问)。缺省 = 都不豁免。 */
  quietWizard?: (uid: string, room: string) => boolean;
}

const mins = (ms: number): number => Math.floor(ms / 60_000);

export const createOverdueScan = (p: OverdueDeps): { scan: () => Promise<{ remind: number; group: number; mirrored: number }> } => {
  const homeOf = (w: Who): string | undefined => {
    if (w.kind !== "wizard") return undefined;
    const t = p.wizardOf(w.id)?.target;
    const base = t ? baseOfKey(t) : undefined;
    const s = base ? p.stateOf(base) : undefined;
    return base && s && isBoundRoom(base) ? base : undefined;
  };
  /** 兜底: 配置的默认聊天, 只在它确实是已有账本的绑定 room 时用。 */
  const defaultRoomOf = (): string | undefined => {
    const c = (p.defaultChat?.() ?? "").trim();
    if (!c || !isBoundRoom(c)) return undefined;
    return p.stateOf(c) ? c : undefined;
  };

  type Out = { remind: number; group: number; mirrored: number; closed?: number };
  const act = (room: string, s: RoomState, { duty, holder, level, idleMs, exhausted, final, reminds, parked, zombie }: OverdueHit, out: Out): void => {
    const holderName = p.nameOf(holder), askerName = p.nameOf(duty.asker), n = mins(idleMs);
    const humanText = (where: string): string => `[agentteam] ⏰ 第 ${reminds ?? 1} 次提醒: ${holderName} 有一条 ${askerName} 的提问 (${duty.msg}${where}) 已 ${n} 分钟没回${final ? " (这是最后一次提醒, 之后不再催)" : ""}`;
    if (level === "remind") {
      // 不走唤醒预算 (照 room-hub reconcileAfter): 预算用尽时 trigger 照写但 wake=[], 去重又认它给过 —— 提醒就静默丢了。
      const v = p.append(room, {
        author: DAEMON, kind: "trigger", origin: "daemon", sys: SYS_OVERDUE_REMIND, to: [holder], re: [duty.msg],
        text: `[agentteam] ${duty.msg} 已 ${n} 分钟没有动静 —— ${STATUS_GUIDE}`,
      }, { budget: Number.MAX_SAFE_INTEGER });
      if (v.ok) out.remind++; else p.log?.warn({ room, msg: duty.msg, reason: v.reason }, "overdue: remind 写入被拒");
      return;
    }
    // 人名下的账提醒到顶、宽限也过完: 收账 (B1)。人一直不说话, 这条账不能永远开着 ——
    // daemon 写 canceled, **唤醒提问的 wizard** (球回到它手里: 改派 / 换人问 / 自己做完)。
    if (level === "close") {
      const v = p.append(room, {
        author: DAEMON, kind: "reply", re: [duty.msg], status: "canceled", statusGiven: true, origin: "daemon", sys: "human-timeout",
        text: `[agentteam] 收掉一条等人无果的账: ${askerName} 问 ${holderName} 的 ${duty.msg} 已提醒 ${reminds ?? 0} 次、${n} 分钟没有回应, 不再挂着; ${askerName} 请自行推进或重新确认。`,
      });
      if (v.ok) out.closed = (out.closed ?? 0) + 1; else p.log?.warn({ room, msg: duty.msg, reason: v.reason }, "overdue: 人名下 duty 自动收账被拒");
      return;
    }
    // 人名下的账: 叫不醒人, 话直接对人说 (镜像进企微); 非绑定 room 的转 home 群见下。
    const human = holder.kind === "human";
    const zombieText = (where: string): string =>
      `[agentteam] 🧟 疑似僵尸账: ${holderName} 名下 ${duty.msg} (来自 ${askerName}${where}) 已 ${n} 分钟没有任何活动 —— 处理人一直没回, 可用 room_duty_cancel 或 agentteam rooms gc 收掉`;
    const v = p.append(room, {
      author: DAEMON, kind: "system", origin: "daemon", sys: zombie ? zombieSysOf(holder.id) : groupSysOf(holder.id), re: [duty.msg],
      text: human ? humanText("")
        : zombie ? zombieText("")
        : parked ? `[agentteam] ⏰ ${holderName} 停在审批卡上 (${duty.msg}, 来自 ${askerName}) 已 ${n} 分钟没有进展 —— 卡在等人点同意/拒绝, 没人点它就永远不动`
        : exhausted ? `[agentteam] ⏰ 球可能不在 ${holderName} 手里: ${duty.msg} (来自 ${askerName}) 已提醒 ${reminds ?? 0} 次, 每次只回了 progress, ${n} 分钟没有实质进展`
        : `[agentteam] ⏰ ${holderName} 名下 ${duty.msg} (来自 ${askerName}) 已 ${n} 分钟没有动静`,
    });
    if (!v.ok) { p.log?.warn({ room, msg: duty.msg, reason: v.reason }, "overdue: group 记录被拒"); return; }
    out.group++;
    if (isBoundRoom(room)) return; // 本身就镜像进企微
    // 外部调用方问的活: 逾期升级发到它自己的 owner room, 不发接待 wizard 的 home —— 那边是
    // 它服务的人的群, 不该被外部请求的进度刷屏, 而且 owner 才是该决定「还做不做」的人。
    const ext = p.externalOf?.(duty.asker);
    if (ext) {
      const owner = overdueOwnerRoom(ext.owner, isBoundRoom);
      if (!owner) {
        p.log?.warn({ room, msg: duty.msg, principal: ext.name, owner: ext.owner }, "overdue: 外部调用方的 owner 不是绑定 room, 只记账本");
        return;
      }
      try {
        const m = p.append(owner, {
          author: DAEMON, kind: "system", origin: "daemon", sys: SYS_OVERDUE_GROUP,
          text: `[agentteam] ⏰ 外部调用方 ${ext.name} 的请求 ${duty.msg} 已 ${n} 分钟没回 (接待 ${holderName}, 在 ${p.roomLabel(room)})`,
        });
        if (m.ok) out.mirrored++; else p.log?.warn({ owner, msg: duty.msg, reason: m.reason }, "overdue: owner room 通知被拒");
      } catch (e) { p.log?.warn({ owner, msg: duty.msg, err: (e as Error).message }, "overdue: owner room 通知失败 (不补发)"); }
      return;
    }
    const home = homeOf(holder) ?? homeOf(duty.asker) ?? defaultRoomOf();
    if (!home) { p.log?.info({ room, msg: duty.msg }, "overdue: 处理人与提问者都没有绑定的 home 群, 只记账本"); return; }
    // 取舍: 上面的 room 内记录已落盘 (去重靠它), home 通知失败 / 抛错就不补发 —— 宁可漏一次通知, 也不重复刷群。
    try {
      const m = p.append(home, {
        author: DAEMON, kind: "system", origin: "daemon", sys: SYS_OVERDUE_GROUP,
        text: human ? humanText(", 在 " + p.roomLabel(room))
          : zombie ? zombieText(", 在 " + p.roomLabel(room))
          : parked ? `[agentteam] ⏰ ${holderName} 停在审批卡上 (${duty.msg}, 来自 ${askerName}, 在 ${p.roomLabel(room)}) 已 ${n} 分钟没有进展 —— 卡在等人点卡`
          : exhausted ? `[agentteam] ⏰ 球可能不在 ${holderName} 手里: ${duty.msg} (来自 ${askerName}, 在 ${p.roomLabel(room)}) 已提醒 ${reminds ?? 0} 次, 每次只回了 progress, ${n} 分钟没有实质进展`
          : `[agentteam] ⏰ ${holderName} 名下 ${duty.msg} (来自 ${askerName}, 在 ${p.roomLabel(room)}) 已 ${n} 分钟没有动静`,
      });
      if (m.ok) out.mirrored++; else p.log?.warn({ home, msg: duty.msg, reason: m.reason }, "overdue: home 群通知被拒");
    } catch (e) { p.log?.warn({ home, msg: duty.msg, err: (e as Error).message }, "overdue: home 群通知失败 (不补发)"); }
  };

  let running = false; // 上一轮还没跑完 (探 pane 慢) 就跳过这一拍
  const scan = async (): Promise<Out> => {
    const c = p.thresholds();
    const o = { remindMs: c.remindMin * 60_000, groupMs: c.groupMin * 60_000, backoff: c.backoff, maxReminds: c.maxReminds, humanMaxReminds: c.humanMaxReminds, humanCloseMs: c.humanCloseMin !== undefined ? c.humanCloseMin * 60_000 : undefined, zombieMs: c.zombieMin !== undefined ? c.zombieMin * 60_000 : undefined };
    const out: Out = { remind: 0, group: 0, mirrored: 0 };
    if (o.remindMs <= 0 && o.groupMs <= 0) return out;
    // 探忙要 await 探 pane, 一轮可能越过下个节拍: 串行化, 不并发写提醒。
    if (running) return out;
    running = true;
    try {
      const now = p.now();
      const states = p.rooms().flatMap((room): Array<[string, RoomState]> => {
        try { const s = p.stateOf(room); return s ? [[room, s]] : []; } catch { return []; } // 坏 room 跳过
      });
      // 血缘索引每轮跨所有 room 建一次: 子件常在另一个 room (dm / adhoc) 里干活。
      const all = states.map(([, s]) => s);
      const known = (uid: string): boolean => !!p.wizardOf(uid);
      const descendant = buildDescendantActivity(all);
      const openChild = buildOpenChildDuties(all, known);
      const closedDone = buildClosedDone(all);
      // 忙不忙按 uid 缓存一轮 (同一处理者的多条 duty 只探一次 pane)。
      const busyCache = new Map<string, boolean>();
      const busyOf = async (uid: string): Promise<boolean> => {
        if (!p.isBusy) return false;
        const hit = busyCache.get(uid);
        if (hit !== undefined) return hit;
        let busy = false;
        try { busy = await p.isBusy(uid); } catch { busy = true; } // 探不出来就当忙: 宁可这一轮不催
        busyCache.set(uid, busy);
        return busy;
      };
      const parkedCache = new Map<string, boolean>();
      const parkedOf = async (uid: string): Promise<boolean> => {
        if (!p.isParked) return false;
        const hit = parkedCache.get(uid);
        if (hit !== undefined) return hit;
        let parked = false;
        try { parked = await p.isParked(uid); } catch { parked = false; }
        parkedCache.set(uid, parked);
        return parked;
      };
      for (const [room, s] of states) {
        for (const hit of overdueDue(s, now, o, known, descendant, openChild, closedDone, p.quietWizard)) {
          // 忙 = 这一轮还在跑 / 停在审批框上: 不落提醒, 等它闲下来下一轮再判 (去重认账本, 不认内存)。
          if (await busyOf(hit.holder.id)) continue;
          // 一条 duty 一个 try: hub.append 遇损坏 room 的 state() 会直接抛, 一条坏的不饿死后面的。
          try { act(room, s, hit, out); } catch (e) { p.log?.warn({ room, msg: hit.duty.msg, err: (e as Error).message }, "overdue: 单条处理失败, 跳过"); }
        }
      }
      // 停在审批卡上的 holder 不算「在干活」, 却因为忙被上面整条跳过 —— 一张卡挂一天也没人知道。
      // 这里补一次 group 行 (不唤醒; 去重与普通 group 行共用)。放在上面之后: 这一轮已经落过 group 的不重复。
      // 没有 isParked (单测 / 只读部署) 就整段跳过: 不为一段永远不触发的判定多付一轮 await。
      if (p.isParked) for (const [room, s] of states) {
        for (const hit of parkedOverdue(s, now, o, known, descendant, openChild, closedDone)) {
          if (!(await parkedOf(hit.holder.id))) continue;
          try { act(room, s, { ...hit, parked: true }, out); } catch (e) { p.log?.warn({ room, msg: hit.duty.msg, err: (e as Error).message }, "overdue: 停卡升级失败, 跳过"); }
        }
      }
      if (out.remind || out.group || out.closed) p.log?.info(out, "overdue: 本轮逾期动作");
      return out;
    } finally { running = false; }
  };
  return { scan };
};
