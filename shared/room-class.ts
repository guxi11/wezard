// room 的「给人看」分类 (agentteam 阶段 2 · P2-rolepage): 服务端把 语义 kind × 传输 × 人话标签 一次算好随 /api/world、
// /api/room、/api/search 下发, 前端不再从 id 前缀猜种类、也不再写死「企微」。纯函数, 无 IO。
// 判据全部来自 shared/room-kind.ts (kindOf / transportOfRoomId); 本文件只加两样东西: 传输的显示名、(kind × 传输) → 标签。
import { DEFAULT_ACCOUNT } from "./account-ns.js";
import { accountOfRoomId, kindOf, transportOfRoomId, type RoomKindV2 } from "./room-kind.js";
import type { TransportId } from "./transport.js";

export interface RoomClass {
  /** 语义 kind (RoomKindV2): 前端的唯一分支依据。 */
  kind: RoomKindV2;
  /** 承载传输; dm / adhoc 不过传输 = 缺省。 */
  transport?: TransportId;
  /** 命名账号 (默认账号不写); 同一平台多个 bot 时区分「哪个 bot 的群」。 */
  account?: string;
  /** 给人看的种类词 (列表 tooltip / 搜索 / 图例): 企微群 / 飞书群 / Slack 频道 thread / 微信 / wizard 两人会话 / 临时多人 room …。 */
  kindLabel: string;
  /** 没名字可显时的短词 (群 / 单聊 / 帖子 / 微信 / room), 给「群 …abc123」式短代号用。 */
  kindShort: string;
}

/** 传输的显示名 —— 「企微」二字只在这里出现一次。 */
export const TRANSPORT_NAME: Readonly<Record<TransportId, string>> = { wecom: "企微", weixin: "微信", feishu: "飞书", slack: "Slack" };

/** 传输自己对「群 / 单聊 / 帖」的叫法 (企微保持今天的字面: 企微群 / 企微单聊 / 帖子 / 频道)。 */
const WORDS: Readonly<Record<TransportId, { group: string; direct: string; thread: string; container: string }>> = {
  wecom: { group: "企微群", direct: "企微单聊", thread: "帖子", container: "频道" },
  weixin: { group: "微信", direct: "微信", thread: "微信", container: "微信" },
  feishu: { group: "飞书群", direct: "飞书单聊", thread: "飞书话题", container: "飞书话题群" },
  slack: { group: "Slack 频道", direct: "Slack 私信", thread: "Slack 频道 thread", container: "Slack 频道" },
};

const LABEL_NO_TRANSPORT: Readonly<Partial<Record<RoomKindV2, string>>> = { dm: "wizard 两人会话", adhoc: "临时多人 room" };

/** 传输的显示名, 命名账号带上账号: 「飞书·sales」; 默认账号 / 没账号 = 「飞书」(与老版本一字不变)。 */
export const transportNameOf = (transport: TransportId, account?: string): string =>
  account && account !== DEFAULT_ACCOUNT ? `${TRANSPORT_NAME[transport]}·${account}` : TRANSPORT_NAME[transport];

/** 种类词: 无传输 (dm / adhoc) 只看 kind; 有传输按该传输的叫法, me 沿用单聊的词。命名账号: 词头的传输名换成带账号的 (「飞书·sales 群」)。 */
export const kindLabelOf = (kind: RoomKindV2, transport?: TransportId, account?: string): string => {
  const own = LABEL_NO_TRANSPORT[kind];
  if (own) return own;
  const t = transport ?? "wecom";
  const w = WORDS[t];
  const word = kind === "group" ? w.group : kind === "thread" ? w.thread : kind === "container" ? w.container : w.direct;
  const named = transportNameOf(t, account);
  if (named === TRANSPORT_NAME[t] || !word.startsWith(TRANSPORT_NAME[t])) return word;
  const rest = word.slice(TRANSPORT_NAME[t].length);
  return `${named} ${rest.trimStart()}`;
};

/** 列表里没有名字可显时的短词 (「群 …abc123」): 与旧 roomShortOf / shortRoom 的 单聊 / 帖子 / 微信 / room / 群 逐字一致。 */
export const kindShortOf = (kind: RoomKindV2, transport?: TransportId): string =>
  kind === "dm" || kind === "adhoc" ? "room"
  : transport === "weixin" ? "微信"
  : kind === "direct" || kind === "me" ? "单聊"
  : kind === "thread" ? "帖子"
  : "群";

/** room id (+ 账本 open 行 / 快照里已有的旧 kind 值) → 分类。
 *  微信 (ilink) 恒是一对一会话: 契约里它的地址叫 group, 但对人而言是单聊 —— 这里记成 direct, 保持微信 room 今天的 💬 / 「微信」观感。 */
export const classifyRoom = (id: string, openKind?: string): RoomClass => {
  const transport = transportOfRoomId(id);
  const account = accountOfRoomId(id);
  const k = kindOf(id, openKind);
  const kind: RoomKindV2 = transport === "weixin" && k === "group" ? "direct" : k;
  return {
    kind, ...(transport ? { transport } : {}), ...(account && account !== DEFAULT_ACCOUNT ? { account } : {}),
    kindLabel: kindLabelOf(kind, transport, account), kindShort: kindShortOf(kind, transport),
  };
};

/** 给带旧 kind 的 room 事实 / 搜索命中加上新分类: kind 换成语义值, 旧值落到 legacyKind (svr 与 daemon 互推的快照仍是旧值, 读侧一律在出口处统一翻译)。 */
export const withRoomClass = <T extends { id: string; kind: string }>(f: T): Omit<T, "kind"> & RoomClass & { legacyKind: string } => {
  const { kind: legacyKind, ...rest } = f;
  return { ...rest, legacyKind, ...classifyRoom(f.id, legacyKind) };
};
