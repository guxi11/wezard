// Slack 的 room id ↔ 原生地址。room id 带命名空间, 企微旧 id 一个不碰:
//   slack:chat:<channel_id>          频道 / 私有频道 / 多人 DM (C… / G…)
//   slack:user:<user_id>             与某人的 DM (发送时 conversations.open 拿 D… 频道)
//   slack:thread:<channel_id>/<ts>   频道里的一个话题 (ts = 根消息的 ts, 形如 1700000000.000100)
// 与 shared/room-kind.ts 的推断一致 (kindOfId / transportOfRoomId): chat→group, user→direct, thread→thread。
import type { Addr } from "../../../shared/transport.js";

const CHANNEL = /^[A-Z][A-Z0-9]{2,}$/;
const USER = /^[UW][A-Z0-9]{2,}$/;
const TS = /^\d{6,}\.\d{1,}$/;

export const ownsRoom = (room: string): boolean => /^slack:(chat|user|thread):/.test(room);

/** 不归 Slack / 形状不对 = undefined。 */
export const addrOfRoom = (room: string): Addr | undefined => {
  const m = /^slack:(chat|user|thread):(.+)$/.exec(room);
  if (!m) return undefined;
  const [, kind, rest] = m as unknown as [string, string, string];
  if (kind === "chat") return CHANNEL.test(rest) ? { kind: "group", chat: rest } : undefined;
  if (kind === "user") return USER.test(rest) ? { kind: "direct", chat: rest } : undefined;
  const [container, root, ...extra] = rest.split("/");
  return container && root && !extra.length && CHANNEL.test(container) && TS.test(root) ? { kind: "thread", container, root } : undefined;
};

export const roomOfAddr = (a: Addr): string =>
  a.kind === "thread" ? `slack:thread:${a.container}/${a.root}` : `slack:${a.kind === "direct" ? "user" : "chat"}:${a.chat}`;

/** 合法的 Slack 消息 ts (拿来当 thread_ts 前先验: 账本行 id 之类不是 ts, 不能原样塞给 Slack)。 */
export const isTs = (s: unknown): s is string => typeof s === "string" && TS.test(s);

/** 人的 id 统一带命名空间。 */
export const whoOf = (userId: string): string => `slack:${userId}`;
export const userIdOf = (who: string): string => (who.startsWith("slack:") ? who.slice("slack:".length) : who);
