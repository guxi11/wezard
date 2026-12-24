// 误生引导幽灵房自愈 (频道帖子配对落定后触发; 不主动扫存量 —— 存量由人决定是否回收)。
//
// 配对超时 (原生帧等了 CHANNEL_PAIR_WAIT_MS 还没配上) 曾在 chat:<opk…> 上误生一个
// kind=wecom-group 的引导房 (guide 作 host)。若之后配对落定, 这里把它收掉:
//   · 配对条目标 ghost (topicRoomOf 不再把残留的 chat:<opk> 当存量帖子 room 落行);
//   · 名下未决 duty 逐条静默 canceled (不唤醒任何人);
//   · 引导离群 + 收掉引导会话/身份 + 清在途引导状态。
// 只有 kind=wecom-group、未绑进别的 room、且 guide 还是成员的 room 才算幽灵 (存量帖子 room 不动)。
import { DAEMON, leaveOps, openDuties, whoKey, type Draft, type JudgeCtx, type RoomOp, type RoomState, type Verdict, type Who } from "../shared/room.js";

export interface GhostRoomDeps {
  roomOf: (id: string) => RoomState | undefined;
  roomOfSource: (source: string) => string | undefined;
  roomKindOf: (s: RoomState) => string;
  /** base 上的引导化身 target ("" = 没有)。 */
  guideOf: (base: string) => string;
  guideUidOf: (guideTarget: string) => string | undefined;
  write: (room: string, ops: readonly RoomOp[]) => void;
  append: (room: string, d: Draft, extra?: Partial<JudgeCtx>, opts?: { noMirror?: boolean }) => Verdict;
  /** 把配对条目标 ghost (之后路由走 topic:<T>/<P>, 不落残留的 chat:<opk>)。 */
  markGhostPair: (base: string) => void;
  finishOnboarding: (base: string) => void;
  /** 收掉引导会话与身份 (killPane + drop)。 */
  reapGuide: (guideTarget: string) => void;
  now: () => number;
  log?: (info: Record<string, unknown>, msg: string) => void;
}

export const GHOST_HEAL_TEXT = "[agentteam] 这条帖子已与频道配对: 本群 room 是配对超时误生的引导房, 自动收掉";

export const healGhostRoom = (base: string, deps: GhostRoomDeps): boolean => {
  if (!base.startsWith("chat:")) return false;
  const s = deps.roomOf(base);
  if (!s || deps.roomKindOf(s) !== "wecom-group") return false;
  if (deps.roomOfSource(base)) return false; // 源已绑进别的 room: 不是幽灵
  const guideTarget = deps.guideOf(base);
  const uid = guideTarget ? deps.guideUidOf(guideTarget) : undefined;
  if (!guideTarget || !uid) return false;
  const guide: Who = { kind: "wizard", id: uid };
  if (!s.members.has(whoKey(guide))) return false;
  deps.markGhostPair(base);
  const at = deps.now();
  const msgs = [...new Set(openDuties(s).map((d) => d.msg))];
  for (const msg of msgs) {
    try {
      deps.append(base, {
        author: DAEMON, kind: "reply", re: [msg], status: "canceled", statusGiven: true,
        origin: "daemon", sys: "ghost-heal", text: GHOST_HEAL_TEXT,
      }, { silent: true, budget: Number.MAX_SAFE_INTEGER }, { noMirror: true });
    } catch { /* 单条失败不挡离群 */ }
  }
  try {
    const cur = deps.roomOf(base);
    if (cur && cur.members.has(whoKey(guide))) deps.write(base, leaveOps(cur, guide, DAEMON, at, "配对已落定, 误生引导房自愈"));
  } catch { /* 离群失败也不挡: 已标 ghost, 不再接行 */ }
  deps.finishOnboarding(base);
  deps.reapGuide(guideTarget);
  deps.log?.({ base, guide: guideTarget, duties: msgs.length }, "channel: 误生引导房自愈收掉");
  return true;
};
