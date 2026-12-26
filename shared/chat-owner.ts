// 同一个原生群被两个 bot 加入 (契约 §4): 先到先得。纯函数, 不碰盘 —— 调用方把账本里的 room 列表 (id + 建立时间) 喂进来。
//   飞书 chat_id 是租户级, 两个 app 在同一个群里看到同一个 chat_id, 所以两个账号都会收到同群的人话;
//   群的主人 = 账本里最早建立的那个 bound room 所属账号, 别的账号收到的该群人话丢弃。DM (`user:`) 不冲突。
import { DEFAULT_ACCOUNT, parseNs, stripAccount } from "./account-ns.js";
import { parseForeignThreadId } from "./topic-room.js";

export interface RoomStamp { id: string; openedAt?: number }

/** room id → 它所在的「原生群」键 (账号段去掉): `feishu@a:chat:C` 与 `feishu@b:thread:C/R` 都是 `feishu:chat:C`; 单聊 / 非外传输 = undefined (不参与争主)。 */
export const nativeGroupOf = (roomId: string): string | undefined => {
  const ns = parseNs(roomId);
  if (!ns) return undefined;
  if (ns.rest.startsWith("chat:")) return stripAccount(roomId);
  const th = parseForeignThreadId(roomId);
  return th ? stripAccount(th.channel) : undefined;
};

/** 争主用的群键 = nativeGroupOf + 默认企微的群 room: 它没有前缀 (`chat:wr…`), 与命名企微 `wecom@b2:chat:wr…` 是同一个原生群 (企微 chatid 是企业级, 两个 bot 看到同一个)。
 *  微信 (`chat:wx_…`) 一对一不争; nativeGroupOf 本身不变 (单账号世界里 `chat:wr…` 不参与争主)。 */
export const nativeKeyOf = (roomId: string): string | undefined =>
  nativeGroupOf(roomId) ?? (/^chat:(?!wx_)[^#/]+$/.test(roomId) ? roomId : undefined);

/** 建立时间升序, 缺失的排最后 (不能直接减: Infinity - Infinity = NaN)。 */
const cmpOpened = (a?: number, b?: number): number => (a === b ? 0 : a === undefined ? 1 : b === undefined ? -1 : a - b);

/** 这个原生群的主人账号: 账本里该群 (含群里话题) 最早建立的 room 所属账号 (`alive` 给了就只数还活着的实例: 被删 / 被拒 / 被摘的 bot 不再占着主人位); 没有任何 room = undefined (谁先建谁是主)。
 *  openedAt 缺失的 room 排在最后 (读不到建立时间的不抢位); 同时间按 id 字典序定一个稳定的赢家。 */
export const chatOwner = (rooms: readonly RoomStamp[], nativeKey: string, alive: (account: string) => boolean = () => true): string | undefined =>
  rooms
    .filter((r) => nativeKeyOf(r.id) === nativeKey && alive(parseNs(r.id)?.account ?? DEFAULT_ACCOUNT))
    .sort((a, b) => cmpOpened(a.openedAt, b.openedAt) || (a.id < b.id ? -1 : 1))
    .map((r) => parseNs(r.id)?.account ?? DEFAULT_ACCOUNT)[0];

// ── 空窗期占位 ──
// 账本里还没有这个群的 room 时 (room 要到处理链末尾才建), 两路首句并发会各建一个 room。进程内按原生群键做同步 check-and-set:
// 第一个通过准入的账号占位, 第二路按非主人处理。账本一旦有主人就以账本为准 (占位只管空窗); 占位带 TTL —— 占位者的话没建出 room
// (命令 / 被别的闸挡了) 时不会把另一个账号永久挡在外面。
export type GroupClaims = Map<string, { account: string; at: number }>;
export const CLAIM_TTL_MS = 60_000;

/** 空窗里已占位的账号 (过期的不算)。 */
export const claimedOwner = (claims: GroupClaims, nativeKey: string, now: number): string | undefined => {
  const c = claims.get(nativeKey);
  return c && now - c.at < CLAIM_TTL_MS ? c.account : undefined;
};

/** 同步 check-and-set: 已有 (未过期) 占位者 = 它; 否则本账号占位。返回此刻的主人。 */
export const claimGroup = (claims: GroupClaims, nativeKey: string, account: string, now: number): string => {
  const held = claimedOwner(claims, nativeKey, now);
  if (held) return held;
  claims.set(nativeKey, { account, at: now });
  return account;
};

/** 账本口子 (daemon/rooms.ts RoomStore 的只读子集): 只对「同一个原生群」的候选 room 取 openedAt —— 不全量折账。
 *  归档的冷 room 照样占着主人位 (archivedStates 是轻状态, 不触发恢复); 损坏的 room 读不出建立时间 = 排最后, 不拖垮入站。 */
export interface RoomLedgerRead {
  ids: () => string[];
  get: (id: string) => { openedAt?: number } | undefined;
  archivedStates?: () => readonly { id: string; openedAt?: number }[];
}
export const chatOwnerIn = (store: RoomLedgerRead, nativeKey: string, alive?: (account: string) => boolean): string | undefined => {
  const openedAt = (id: string): number | undefined => { try { return store.get(id)?.openedAt; } catch { return undefined; } };
  const live = store.ids().filter((id) => nativeKeyOf(id) === nativeKey).map((id) => ({ id, openedAt: openedAt(id) }));
  const cold = (store.archivedStates?.() ?? []).filter((r) => nativeKeyOf(r.id) === nativeKey);
  return chatOwner([...live, ...cold], nativeKey, alive);
};
