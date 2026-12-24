// 微信 room id ↔ 契约地址 (纯函数)。room id 沿用 `chat:wx_…` (shared/room-kind.ts transportOfRoomId 的判据), 不迁移账本;
// 传输层的 chat = weixin.ts 的 chatId (`wx_…`, 不带 `chat:`)。微信 ClawBot 一人一 bot, 但与企微群同构记为 group (旧帧 chattype 也是 group)。
import type { Addr } from "../../../shared/transport.js";

const PREFIX = "chat:";

export const chatIdOfRoom = (room: string): string | undefined =>
  room.startsWith(`${PREFIX}wx_`) && room.length > PREFIX.length + 3 ? room.slice(PREFIX.length) : undefined;

export const roomOfChat = (chatId: string): string => `${PREFIX}${chatId}`;

export const addrOf = (room: string): Addr | undefined => {
  const chat = chatIdOfRoom(room);
  return chat ? { kind: "group", chat } : undefined;
};

export const roomOf = (a: Addr): string => roomOfChat(a.kind === "thread" ? a.root : a.chat);
