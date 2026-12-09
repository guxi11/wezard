// room 成员自动清退 (看门狗节拍的一拍, 纯规划部分; 手动整理见 room-prune.ts 的 POST /room/prune)。
// 成员只增不减的两个成因:
//   (1) 名册里的身份被 drop (引导化身 / 出生回滚 / 同名顶替 / 迁移遗留) 却没走 forgetWizard → 没写 leave,
//       账本里留着一个名册已无记录的 uid, rolepage 只能拿 id 当名字 (= 「无名成员」);
//   (2) spawn / delegate 带 room 免审进群后, 干完活的执行者从不退群 (活着的身份, 名字在, 只是一直占着座位)。
// 规则 (只动 wizard 成员; 人 / daemon / monitor 永远保留; 带账的先由 leaveOps 落 canceled):
//   · 名册已无此身份 —— 任何 room 都退 (「已离开 (名册已无此身份)」)。
//   · 非绑定 room (dm / adhoc) 里「交差」的执行者 —— 退。交差 = 不是 host、不是 dm 两端、名下没有未结 duty、
//     没有自己开出去还没人关的 duty、没订阅、游标之后没有叫它的行、且 settleMs 内没动静 (说话 / 刚入群)。
//     绑定 room (企微群 / 单聊 / 帖子) 不按闲置清: 那里的成员是群的常驻班底, 要清走 POST /room/prune。
//   · 刚入群 graceMs 内不判 (出生中的身份名册落得比 join 晚一拍)。
// 退了的人再被点名 (room_invite / spawn|delegate 带 room) 照常回来, 退群不丢身份与记忆。
import { DAEMON, applyOp, dmPeers, holderOf, isBoundRoom, leaveOps, openDuties, roomHost, sameWho } from "../shared/room.js";
import type { MsgRow, RoomOp, RoomState, Who } from "../shared/room.js";

export interface TidyCtx {
  now: number;
  /** 非绑定 room 里「多久没动静算交差」; 0 = 不清闲置, 只清名册已无的。 */
  settleMs: number;
  /** 刚入群的宽限。 */
  graceMs: number;
  /** 名册是否还有这个 uid。 */
  known: (uid: string) => boolean;
}
export interface TidyDrop { who: Who; why: string }

const hoursOf = (ms: number): string => Math.round(ms / 3600_000) + "h";

/** 一个 room 该清谁。纯函数: 不改 s。 */
export const selectTidy = (s: RoomState, ctx: TidyCtx): TidyDrop[] => {
  const unbound = !isBoundRoom(s.id);
  const host = roomHost(s);
  const peers = new Set(dmPeers(s.id) ?? []);
  const duties = openDuties(s);
  const lastSpoke = new Map<string, number>();
  for (const m of s.msgs as MsgRow[]) {
    if (m.origin === "migrate") continue;
    const k = m.author.kind + ":" + m.author.id;
    lastSpoke.set(k, Math.max(lastSpoke.get(k) ?? 0, m.at));
  }
  return [...s.members.values()].sort((a, b) => a.ord - b.ord).flatMap((m): TidyDrop[] => {
    const who = m.who;
    if (who.kind !== "wizard" || m.role === "monitor") return [];
    if (ctx.now - m.since < ctx.graceMs) return [];
    if (!ctx.known(who.id)) return [{ who, why: "名册已无此身份" }];
    if (!unbound || ctx.settleMs <= 0) return [];
    const quietSince = Math.max(m.since, lastSpoke.get("wizard:" + who.id) ?? 0);
    const busy =
      sameWho(host, who) || peers.has(who.id) || m.watch
      || duties.some((d) => sameWho(holderOf(s, d), who) || sameWho(d.asker, who))
      || s.msgs.some((r) => r.seq > m.seen && r.wake.includes(who.id))
      || ctx.now - quietSince < ctx.settleMs;
    return busy ? [] : [{ who, why: "交差退群: " + hoursOf(ctx.now - quietSince) + " 没动静, 名下无账" }];
  });
};

/** 一次落多人: 在克隆上顺序 fold, 保证 seq 连续 (同 room-prune 的 pruneLeaveOps)。 */
export const tidyLeaveOps = (s: RoomState, drops: readonly TidyDrop[], now: number): RoomOp[] => {
  let st: RoomState = { ...s, members: new Map(s.members), msgs: [...s.msgs], byId: new Map(s.byId), duties: new Map(s.duties), everMembers: new Map(s.everMembers) };
  return drops.flatMap((d) => {
    const ops = leaveOps(st, d.who, DAEMON, now, d.why);
    st = ops.reduce(applyOp, st);
    return ops;
  });
};
