// room 的语义种类 (agentteam 阶段 2 · P2-contract): 与传输正交的 kind 表, 取代「靠 id 前缀猜」。
// 设计见 docs/evolve/agentteam-transport.md §3。**只新增: shared/room.ts 的 RoomKind / isBoundRoom / roomMark 与
// shared/room-view.ts 的 KIND_BY_PREFIX 原样不动**, 由后续 cut-room 节点改读这里。本文件不 import 它们 (shared/room.ts 体量大且
// 将被别的节点改), 旧 RoomKind 值以字符串字面量重述; 推断结果与它们的一致性由 tests/transport-contract.test.ts 钉住。
import { isNamespaced, parseNs, stripNs } from "./account-ns.js";
import type { TransportCaps, TransportId } from "./transport.js";

export const ROOM_KINDS = ["group", "direct", "thread", "container", "me", "dm", "adhoc"] as const;
export type RoomKindV2 = (typeof ROOM_KINDS)[number];
export const isRoomKindV2 = (s: unknown): s is RoomKindV2 => typeof s === "string" && (ROOM_KINDS as readonly string[]).includes(s);

/** shared/room.ts 的旧 RoomKind 取值 (账本 open 行里已落盘的那些)。 */
export type LegacyRoomKind = "wecom-group" | "wecom-dm" | "topic-post" | "channel" | "wx" | "dm" | "adhoc";

/** 传输必须具备才能承载某种 room 的能力 (TransportCaps 的布尔子集)。 */
export type RequiredCap = "threads" | "createThread" | "history";
/** 有则用、没有就降级的能力。 */
export type WantedCap = "placeholder" | "cards" | "media" | "createThread" | "history";

/** inbox 注入头里的出站等级标记 (与 shared/room.ts ROOM_MARKS 同值): 群 / 单 = 绑定传输, 私 / 临 = 只在 rolepage。 */
export type KindMark = "群" | "单" | "私" | "临";

export interface KindSpec {
  /** 绑定传输: 每条 msg 行都镜像出去 (≡ isBoundRoom)。container 本身不是可写 room, 记 false。 */
  bound: boolean;
  /** 无点名的人话交给 host (或 monitor) —— room.ts wakeTargets 里 `isBoundRoom && 人话 && 无点名` 那一支。 */
  wakeHostOnHuman: boolean;
  /** 新 room 走 onboarding 引导 (只有新群: onboarding.ts 要 `chat:` 群 id)。 */
  onboarding: boolean;
  /** host 类按容器绑定 (wrc.channel.steward.<container>): container 是绑定点, thread 每帖一个实例。 */
  hostByContainer: boolean;
  /** 可作为 `send` 的落点 (container 只是开新帖的地址)。 */
  writable: boolean;
  mark: KindMark;
  /** 缺了就不能承载这种 room 的传输能力。 */
  requires: readonly RequiredCap[];
  /** 有最好, 没有就降级 (降级方式见 degrade)。 */
  wants: readonly WantedCap[];
  /** 一句话: 缺 wants 时怎么办 / 缺 requires 时怎么办。 */
  degrade: string;
}

export const KIND_SPECS: Readonly<Record<RoomKindV2, KindSpec>> = {
  group: {
    bound: true, wakeHostOnHuman: true, onboarding: true, hostByContainer: false, writable: true, mark: "群",
    requires: [], wants: ["placeholder", "cards", "media"],
    degrade: "卡片降编号菜单 (cards:menu) / 纯文本 (cards:none); 无占位就不开; 无媒体就只发文本",
  },
  direct: {
    bound: true, wakeHostOnHuman: true, onboarding: false, hostByContainer: false, writable: true, mark: "单",
    requires: [], wants: ["placeholder", "cards", "media"],
    degrade: "同 group; 审批卡的默认落点",
  },
  thread: {
    bound: true, wakeHostOnHuman: true, onboarding: false, hostByContainer: true, writable: true, mark: "群",
    requires: ["threads"], wants: ["cards", "media", "createThread"],
    degrade: "传输无 threads → 不提供 thread room; 卡片走 cardTarget 改投; 无 createThread 则「chat_say 到容器」开不了新帖",
  },
  container: {
    bound: false, wakeHostOnHuman: false, onboarding: false, hostByContainer: true, writable: false, mark: "群",
    requires: ["createThread"], wants: ["history"],
    degrade: "不是可写 room, 只是开新帖的地址 + host 类的绑定点; 无 history 则 read_channel 不可用",
  },
  me: {
    bound: true, wakeHostOnHuman: true, onboarding: false, hostByContainer: false, writable: true, mark: "单",
    requires: [], wants: ["placeholder"],
    degrade: "在原发生地 cover 占位; 无占位就回落 direct",
  },
  dm: {
    bound: false, wakeHostOnHuman: false, onboarding: false, hostByContainer: false, writable: false, mark: "私",
    requires: [], wants: [], degrade: "wizard 之间, 不过传输",
  },
  adhoc: {
    bound: false, wakeHostOnHuman: false, onboarding: false, hostByContainer: false, writable: false, mark: "临",
    requires: [], wants: [], degrade: "3 人以上临时 room, 不过传输",
  },
};

export const specOf = (k: RoomKindV2): KindSpec => KIND_SPECS[k];

// ── 旧值 / id 前缀 → 语义 kind ───────────────────────────────────────────────

const LEGACY: Readonly<Record<LegacyRoomKind, RoomKindV2>> = {
  "wecom-group": "group", "wecom-dm": "direct", "topic-post": "thread", channel: "container", wx: "group", dm: "dm", adhoc: "adhoc",
};
/** 旧值里只有「不是 dm / user: 的都算群」这种粗粒度的两个 (账本里 me: / topic: 也写成 wecom-group): id 能分得更细时听 id 的。 */
const COARSE: ReadonlySet<string> = new Set<LegacyRoomKind>(["wecom-group", "wx"]);

const isLegacy = (s: unknown): s is LegacyRoomKind => typeof s === "string" && Object.prototype.hasOwnProperty.call(LEGACY, s);

/** 只看 id 形状的推断 (无 open 行可参考)。与 isBoundRoom / roomMark / room-view KIND_BY_PREFIX 同判据; `me:` 与 `topic:` 比旧表更细。
 *  频道 room (旧 `chat:<topic_id>`) 与群 id 同形, 只有 open 行的 kind 或 channel 表能认出 —— 这里一律当 group。 */
export const kindOfId = (id: string): RoomKindV2 =>
  id.startsWith("dm:") ? "dm"
  : id.startsWith("adhoc:") ? "adhoc"
  : id.startsWith("me:") ? "me"
  : id.startsWith("topic:") || (isNamespaced(id) && stripNs(id).startsWith("thread:")) ? "thread"
  : id.startsWith("user:") || (isNamespaced(id) && stripNs(id).startsWith("user:")) ? "direct"
  : "group";

/** room 的语义 kind: open op 上写了新 kind 就用它, 否则从旧 RoomKind 值与 id 前缀推断。 */
export const kindOf = (roomId: string, openKind?: string): RoomKindV2 => {
  if (isRoomKindV2(openKind)) return openKind;
  const byId = kindOfId(roomId);
  if (!isLegacy(openKind)) return byId;
  const legacy = LEGACY[openKind];
  return COARSE.has(openKind) && byId !== "group" ? byId : legacy;
};

/** 这个 room 绑不绑传输 (≡ shared/room.ts isBoundRoom: 非空且不是 dm: / adhoc:)。只看 id —— 绑定与否从来不看 open 行。 */
export const isBoundId = (roomId: string): boolean => !!roomId && !roomId.startsWith("dm:") && !roomId.startsWith("adhoc:");

/** room id 归哪个传输: `feishu:` / `slack:` 前缀 → 对应传输, `chat:wx_` → weixin, 其余旧 id → wecom;
 *  dm: / adhoc: 不绑传输 → undefined (设计稿写「其余 → wecom」, 但没有传输的 room 不该被问到任何传输)。 */
export const transportOfRoomId = (id: string): TransportId | undefined =>
  id.startsWith("dm:") || id.startsWith("adhoc:") ? undefined
  : parseNs(id)?.kind ?? (id.startsWith("chat:wx_") ? "weixin" : "wecom");

/** room id 属于哪个账号: 外传输 (feishu / slack) 的 room → 账号名 (默认账号 = "default"); 企微 / 微信 / dm / adhoc 没有账号 = undefined。 */
export const accountOfRoomId = (id: string): string | undefined => parseNs(id)?.account;

// ── 能力要求 ────────────────────────────────────────────────────────────────

const capHas = (c: TransportCaps, k: RequiredCap): boolean => (k === "threads" ? c.threads : k === "createThread" ? c.createThread : c.history);
const wantHas = (c: TransportCaps, k: WantedCap): boolean =>
  k === "placeholder" ? c.placeholder !== null : k === "cards" ? c.cards === "native" : k === "createThread" ? c.createThread : k === "history" ? c.history : c.media !== "none";

/** 传输 caps 能不能承载这种 room: missing = 缺的硬要求; degraded = 缺的软能力 (照常能用, 但走降级)。 */
export const supports = (kind: RoomKindV2, caps: TransportCaps): { ok: boolean; missing: RequiredCap[]; degraded: WantedCap[] } => {
  const s = KIND_SPECS[kind];
  const missing = s.requires.filter((k) => !capHas(caps, k));
  return { ok: missing.length === 0, missing, degraded: s.wants.filter((k) => !wantHas(caps, k)) };
};
