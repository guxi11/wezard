// Slack 的 room id ↔ 原生地址。room id 带命名空间, 企微旧 id 一个不碰:
//   slack:chat:<channel_id>          频道 / 私有频道 / 多人 DM (C… / G…)
//   slack:user:<user_id>             与某人的 DM (发送时 conversations.open 拿 D… 频道)
//   slack:thread:<channel_id>/<ts>   频道里的一个话题 (ts = 根消息的 ts, 形如 1700000000.000100)
// 与 shared/room-kind.ts 的推断一致 (kindOfId / transportOfRoomId): chat→group, user→direct, thread→thread。
// 多账号: 命名账号前缀是 `slack@<account>:` (shared/account-ns.ts 是唯一读写前缀处); makeSlackAddr(account) 产出该账号的一组函数,
// 文件末尾的具名导出 = 默认账号, 与老版本一字不变。
import { DEFAULT_ACCOUNT, nsPrefix, parseNs } from "../../../shared/account-ns.js";
import type { Addr } from "../../../shared/transport.js";

const CHANNEL = /^[A-Z][A-Z0-9]{2,}$/;
const USER = /^[UW][A-Z0-9]{2,}$/;
const TS = /^\d{6,}\.\d{1,}$/;

export const makeSlackAddr = (account: string = DEFAULT_ACCOUNT) => {
  const acct = account || DEFAULT_ACCOUNT;
  const prefix = nsPrefix("slack", acct);
  /** 去掉本账号前缀; 不是本账号的 id = undefined (默认账号绝不认 `slack@x:`)。 */
  const restOf = (id: string): string | undefined => {
    const ns = parseNs(id);
    return ns && ns.kind === "slack" && ns.account === acct ? ns.rest : undefined;
  };

  const ownsRoom = (room: string): boolean => /^(chat|user|thread):/.test(restOf(room) ?? "");

  /** 不归本账号 / 形状不对 = undefined。 */
  const addrOfRoom = (room: string): Addr | undefined => {
    const m = /^(chat|user|thread):(.+)$/.exec(restOf(room) ?? "");
    if (!m) return undefined;
    const [, kind, rest] = m as unknown as [string, string, string];
    if (kind === "chat") return CHANNEL.test(rest) ? { kind: "group", chat: rest } : undefined;
    if (kind === "user") return USER.test(rest) ? { kind: "direct", chat: rest } : undefined;
    const [container, root, ...extra] = rest.split("/");
    return container && root && !extra.length && CHANNEL.test(container) && TS.test(root) ? { kind: "thread", container, root } : undefined;
  };

  const roomOfAddr = (a: Addr): string =>
    a.kind === "thread" ? `${prefix}thread:${a.container}/${a.root}` : `${prefix}${a.kind === "direct" ? "user" : "chat"}:${a.chat}`;

  /** 人的 id 统一带命名空间。 */
  const whoOf = (userId: string): string => `${prefix}${userId}`;
  const userIdOf = (who: string): string => restOf(who) ?? who;

  return { account: acct, prefix, ownsRoom, addrOfRoom, roomOfAddr, whoOf, userIdOf };
};
export type SlackAddr = ReturnType<typeof makeSlackAddr>;

/** 合法的 Slack 消息 ts (拿来当 thread_ts 前先验: 账本行 id 之类不是 ts, 不能原样塞给 Slack)。 */
export const isTs = (s: unknown): s is string => typeof s === "string" && TS.test(s);

/** 默认账号 (老前缀 `slack:`)。 */
export const { ownsRoom, addrOfRoom, roomOfAddr, whoOf, userIdOf } = makeSlackAddr();
