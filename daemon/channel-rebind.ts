// 频道换绑到一个工作区 (人 2026-11-23: 「绑定工作区为 cc-wecom」)。
//
// 频道 = 一条 (steward, workspace) 的管家绑定 (wrc.channel.steward.<topic> 存**管家名**)。
// 「换绑到目录 D」= 找到 / 新建 D 的管家 → 写频道表 → 该频道每个 topic room (含旧 chat:<opk> 帖子
// room; 频道自己没有 room, 存档频道 room 不动) 里坐上**新管家在本 room 的分身**。换绑之后这个频道的管家身份就是 D 的那个管家: 各 room 的旧管家不再是
// 本 room 的 host (手闸 / 宪章随之不再算它), 但它**不离开 room** —— 它手上可能还有没交代的件,
// leave 会把它们全部 canceled (那是人的提问, 见 leaveOps)。
//
// host = 加入序最小的 wizard 成员 (shared/room.ts hostOf)。新分身要当 host 只能坐最前面:
// 它的 ord 取 1 (空着就用 1), 不抢任何人的号、不动任何人的成员记录。
//
// 幂等: 已经绑这个管家 = 只补座位; 本 room 已有这个管家的分身 = 一个字节都不写。
import type { Config } from "../shared/config.js";
import { DAEMON, applyOp, roomHost, sameWho, whoKey, type RoomOp, type RoomState } from "../shared/room.js";
import { baseOfKey, isDmBase } from "../shared/session-label.js";
import { channelBaseOf } from "../shared/topic-room.js";
import { channelOf, topicRoomsOf } from "./channel-posts.js";
import { instanceName, normPath, validClassName } from "./classes.js";
import { bindChannelSteward, validateWorkspace } from "./onboarding.js";
import { anchorOf, identityOf, type WizardStore } from "./wizard.js";
import { appointedSteward, dmReceptionIdentity, localManifestation, stewardIdentityOf } from "./steward.js";

export interface ChannelRebindArgs {
  cfg: Config;
  /** config.jsonc —— 频道表要热写回文件 (patchJsonc)。 */
  sourcePath: string;
  store: WizardStore;
  stateOf: (room: string) => RoomState | undefined;
  /** 账本里现有的全部 room id (topic room 从中按频道筛)。 */
  roomIds: () => readonly string[];
  write: (room: string, ops: RoomOp[]) => void;
  /** 裸 topic_id (频道 id, 不是帖子 opk… 群 id)。 */
  topicId: string;
  workspace: string;
  /** 新管家的名字; 缺省 = 目录已有管家就复用它, 没有就自动中性名。 */
  name?: string;
  now?: () => number;
}

export interface ChannelRebindSeat {
  room: string;
  /** 本 room 的分身 target (空 = 没落成 / 没有账本)。 */
  seat: string;
  /** 换绑之后本 room 的 host (wizard uid; 空 = 没有 wizard 成员)。 */
  host: string;
  /** 没换 / 没换成的理由。 */
  note?: string;
}

export interface ChannelRebindResult {
  ok: boolean;
  reason?: string;
  topicId: string;
  className: string;
  classId: string;
  /** 这次新建了管家 (false = 复用 / 只是补座位)。 */
  createdClass: boolean;
  rooms: ChannelRebindSeat[];
}

interface SeatDeps {
  store: WizardStore;
  stateOf: (room: string) => RoomState | undefined;
  write: (room: string, ops: RoomOp[]) => void;
  now: () => number;
}

/** 让身份 `identity` 在本 room 的分身坐到最前面当 host (旧 host 不离开)。幂等: 已在座 = 一个字节都不写。
 *  `promote` = 已在座但不是 host 时也把它挪到最前 (单聊解绑回落用; 频道 / 群保持「座位没动」的老行为)。 */
const seatFront = (d: SeatDeps, room: string, identity: string, promote = false): ChannelRebindSeat => {
  const s = d.stateOf(room);
  if (!s) return { room, seat: "", host: "", note: "没有 room 账本" };
  const seat = localManifestation(d.store, room, identity);
  const rec = seat ? d.store.get(seat) : undefined;
  if (!seat || !rec?.uid) return { room, seat: "", host: "", note: "新分身没落成" };
  const who = { kind: "wizard" as const, id: rec.uid };
  const host0 = roomHost(s);
  const seated = s.members.has(whoKey(who));
  if (seated && !(promote && !sameWho(host0, who))) {
    return { room, seat, host: host0?.id ?? "", ...(sameWho(host0, who) ? {} : { note: "这个分身已在座, 但不是 host (座位没动)" }) };
  }
  // 坐到最前面: 1 号空着就用 1 号, 否则取现有最小 ord 再往前一格。
  // 已在座要挪 (promote) 时只能比所有人都靠前, 1 号空着也不能用 (它可能排在现任 host 后面)。
  const used = new Set([...s.members.values()].map((m) => m.ord));
  let ord = seated ? Math.min(...used) - 1 : 1;
  while (used.has(ord)) ord -= 1;
  const cur = structuredClone(s);
  const ops: RoomOp[] = [{ op: "join", at: d.now(), room, who, ord, via: "invite", by: DAEMON, ...(seated ? { reseat: true as const } : {}) }];
  ops.forEach((o) => applyOp(cur, o));
  d.write(room, ops);
  return { room, seat, host: roomHost(cur)?.id ?? "" };
};

/** 频道管家表里 `<key>` 这一项被写时 (config_set wrc.channel.steward.<key>): 该频道每个 topic room 的 host 换成新绑身份
 *  在本 room 的分身。不是这条路径 / 值空 (unset) / 认不出身份 = 空数组。只补座位, 不碰 config。 */
export const reseatChannelHosts = (a: {
  cfg: Config;
  store: WizardStore;
  stateOf: (room: string) => RoomState | undefined;
  roomIds: () => readonly string[];
  write: (room: string, ops: RoomOp[]) => void;
  path: readonly string[];
  now?: () => number;
}): ChannelRebindSeat[] => {
  const [wrc, channel, steward, ...rest] = a.path;
  const topicId = rest.join(".");
  if (wrc !== "wrc" || channel !== "channel" || steward !== "steward" || !topicId) return [];
  const identity = stewardIdentityOf(a.cfg, a.store, channelBaseOf(topicId));
  if (!identity) return [];
  const d: SeatDeps = { store: a.store, stateOf: a.stateOf, write: a.write, now: a.now ?? (() => Date.now()) };
  return topicRoomsOf(a.cfg, topicId, a.roomIds()).map((room) => seatFront(d, room, identity));
};

/** 单聊的管家绑定被写 / 删 (config_set chatPolicy.<单聊 base>.steward): 这个单聊 room 的 host 换成此刻的接待身份在本 room 的分身
 *  —— 绑定 = 管家名在本单聊的化身 (没有就领号新开), 解绑 = 回落到全局管家 (它的旧化身还在座, 只是挪回最前)。
 *  旧 host 不离开 (账本历史、手上的账、transcript 都留着)。不是单聊的 chatPolicy 路径 (群 / 话题) 一律空数组 ——
 *  群的接待靠 stewardRoute + bareDefersToHost, 不在这里动。只补座位, 不碰 config、不起 pane (首条人话进门时 dispatch 起)。 */
export const reseatDmHost = (a: {
  cfg: Config;
  store: WizardStore;
  stateOf: (room: string) => RoomState | undefined;
  write: (room: string, ops: RoomOp[]) => void;
  path: readonly string[];
  now?: () => number;
}): ChannelRebindSeat[] => {
  const [policy, base, field, ...rest] = a.path;
  // `chatPolicy.<单聊>.steward` 写 / 删, 或整条 `chatPolicy.<单聊>` 被 unset (steward 一并没了)。
  if (policy !== "chatPolicy" || !base || !isDmBase(base) || rest.length || (field !== undefined && field !== "steward")) return [];
  const identity = dmReceptionIdentity(a.cfg, a.store, base);
  if (!identity) return [];
  const d: SeatDeps = { store: a.store, stateOf: a.stateOf, write: a.write, now: a.now ?? (() => Date.now()) };
  return [seatFront(d, base, identity, true)];
};

/** 把一个频道绑到 `workspace` 的管家, 并让每个 room 的 host 换成本 room 的新分身。 */
export const rebindChannel = (a: ChannelRebindArgs): ChannelRebindResult => {
  const now = a.now ?? (() => Date.now());
  const topicId = (a.topicId ?? "").trim();
  const base = channelBaseOf(topicId);
  const fail = (reason: string): ChannelRebindResult => ({
    ok: false, reason, topicId, className: "", classId: "", createdClass: false, rooms: [],
  });
  if (!topicId) return fail("topicId 必填 (裸频道 id)");
  if (!channelOf(a.cfg, base)) return fail("不是已认出的频道: " + topicId);
  const v = validateWorkspace(a.workspace ?? "");
  if (!v.ok) return fail("目录不行: " + v.reason);
  const want = normPath(v.abs);
  const classes = a.store.classes;
  if (!classes) return fail("管家表不可用");

  const wantName = (a.name ?? "").trim();
  const named = wantName ? classes.byName(wantName) : undefined;
  if (named) {
    if (named.role !== "steward") return fail("." + named.name + " 不是管家");
    if (named.workspace !== want) {
      return fail("管家 " + named.name + " 的工作区是 " + (named.workspace || "(空)") + " —— 换目录要另起一个管家 (不给 name 即自动)");
    }
  }
  let cls = named ?? classes.byKey("steward", want);
  let createdClass = false;
  if (!cls) {
    // 新建: 锚点 target 必须是空闲的 —— 它在频道 room 的默认会话位置上, 顶掉别人的记录 = 顶掉别人的会话。
    const at = a.store.get(base);
    if (at && identityOf(at) !== base) {
      return fail("锚点 " + base + " 上已经有别的身份的记录 (" + (at.name || identityOf(at)) + ")");
    }
    const clsName = wantName || a.store.nextName();
    if (!validClassName(clsName)) return fail("管家名不合法: " + clsName);
    // 人物的设定 (职责 / 专长) 跟人走, 不跟目录走 —— 从旧绑定的锚点抄一份。
    const prev = stewardIdentityOf(a.cfg, a.store, base);
    const prevAnchor = prev ? anchorOf(a.store, prev) : undefined;
    cls = classes.create({
      id: base, name: clsName, role: "steward", workspace: want,
      description: prevAnchor?.description ?? "",
      ...(prevAnchor?.expertise !== undefined ? { expertise: prevAnchor.expertise } : {}),
    });
    a.store.upsert(base, {
      kind: "steward", workspace: want, identity: cls.id, ordinal: 1, name: instanceName(cls.name, 1),
    });
    createdClass = true;
  }

  // 频道表 + 帖子级的旧绑定 (同频道只留一条绑定); 座位只给 topic room。
  const rooms = topicRoomsOf(a.cfg, topicId, a.roomIds());
  if (((a.cfg.wrc.channel.steward ?? {})[topicId] ?? "") !== cls.name) {
    bindChannelSteward(a.cfg, a.sourcePath, topicId, cls.name, [base, ...rooms].filter((b) => !!appointedSteward(a.cfg, b)));
  }

  const seats = rooms.map((room) => seatFront({ store: a.store, stateOf: a.stateOf, write: a.write, now }, room, cls!.id));
  return { ok: true, topicId, className: cls.name, classId: cls.id, createdClass, rooms: seats };
};
