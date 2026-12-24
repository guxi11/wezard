// 企微的 room id ↔ 原生地址 (纯函数)。企微旧 id 一个不改 (docs/evolve/agentteam-transport.md §2):
//   chat:<chatid>        群 (含 `~bot` 后缀、频道帖子的 opk… 群、存档频道 chat:<topic_id>: 同形, 只能当群)
//   user:<userid>        单聊
//   topic:<T>/<P>        频道帖子 (一帖一 room); topic_id 含 `/` 时按已知频道表取最长匹配 (parseTopicRoomIdWith)
//   me:<…>               `.me` 路由: 归企微但不是可发的地址 (addrOf = undefined, 出站在原发生地由占位气泡处理)
// 不归企微: `chat:wx_…` (微信), `feishu:` / `slack:` (新传输), `dm:` / `adhoc:` (不绑传输)。
// `#slot` 是 target key 的槽位后缀, 不是 room id 的一部分: 解析时剥掉 (所以 roomOf(addrOf(r)) === r 只对不带槽位的 r 成立)。
import { parseTopicRoomIdWith, topicRoomId } from "../../../shared/topic-room.js";
import { transportOfRoomId } from "../../../shared/room-kind.js";
import type { Addr } from "../../../shared/transport.js";

const baseOf = (room: string): string => room.split("#")[0] ?? "";

/** 这个 room id 归企微吗 (形状层面; `me:` 也归它)。 */
export const wecomOwns = (room: string): boolean => {
  const r = baseOf(room);
  return transportOfRoomId(r) === "wecom" && /^(chat|user|topic|me):./u.test(r);
};

/** room id → 企微原生地址; 不归企微 / 不是可发的 room (me: / 残缺的 topic:) = undefined。 */
export const wecomAddrOf = (room: string, channels: readonly string[] = []): Addr | undefined => {
  const r = baseOf(room);
  if (!wecomOwns(r)) return undefined;
  if (r.startsWith("topic:")) {
    const t = parseTopicRoomIdWith(r, channels);
    return t ? { kind: "thread", container: t.channel, root: t.post } : undefined;
  }
  if (r.startsWith("user:")) return { kind: "direct", chat: r.slice("user:".length) };
  if (r.startsWith("chat:")) return { kind: "group", chat: r.slice("chat:".length) };
  return undefined;
};

/** 与 wecomAddrOf 互逆。 */
export const wecomRoomOf = (a: Addr): string =>
  a.kind === "thread" ? topicRoomId(a.container, a.root) : a.kind === "direct" ? `user:${a.chat}` : `chat:${a.chat}`;
