// 飞书的 room id ↔ 原生地址 (纯函数)。id 形状与 shared/room-kind.ts 的推断一致:
//   feishu:chat:<chat_id>               群          → { kind: "group", chat }
//   feishu:user:<open_id>               单聊        → { kind: "direct", chat: <open_id> }  (发单聊直接按 open_id 投, 不需要 p2p 的 chat_id)
//   feishu:thread:<chat_id>/<root_msg>  话题 / 线程  → { kind: "thread", container: chat_id, root: 根消息 id }
// 人的 id 一律 `feishu:<open_id>`。
import type { Addr } from "../../../shared/transport.js";

export const ROOM_PREFIX = "feishu:";

export const roomOf = (a: Addr): string =>
  a.kind === "thread" ? `${ROOM_PREFIX}thread:${a.container}/${a.root}` : `${ROOM_PREFIX}${a.kind === "direct" ? "user" : "chat"}:${a.chat}`;

export const addrOf = (room: string): Addr | undefined => {
  const m = /^feishu:(chat|user|thread):(.+)$/.exec(room);
  if (!m) return undefined;
  if (m[1] !== "thread") return { kind: m[1] === "user" ? "direct" : "group", chat: m[2]! };
  const i = m[2]!.indexOf("/");
  const [container, root] = i < 0 ? ["", ""] : [m[2]!.slice(0, i), m[2]!.slice(i + 1)];
  return container && root ? { kind: "thread", container, root } : undefined;
};

export const owns = (room: string): boolean => room.startsWith(ROOM_PREFIX);

/** 飞书 open_id → 带命名空间的人 id。 */
export const humanId = (openId: string): string => `${ROOM_PREFIX}${openId}`;
/** 反向: `feishu:ou_x` / `ou_x` → `ou_x`。 */
export const openIdOf = (id: string): string => (id.startsWith(ROOM_PREFIX) ? id.slice(ROOM_PREFIX.length) : id);
