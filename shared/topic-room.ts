// 频道帖子 room 的 id (docs/evolve/channel-topic-rooms.md §2.1): `topic:<topic_id>/<post_id>`。
//
// 频道归属从 id 本身读得出 —— 读模型 / 出站 / 引导都不必再查 channel-posts 映射。纯字符串, 不碰盘、
// 不 import daemon (shared/room.ts 的出站规划也要用)。topic_id / post_id 都是企微给的不透明 id, 不含
// `/` 与 `#` (`#` 是 target key 的 slot 分隔, 见 session-label.ts)。
export const TOPIC_ROOM_PREFIX = "topic:";

export interface TopicRoomRef { channel: string; post: string }

/** (频道, 帖子) → room id。 */
export const topicRoomId = (channel: string, post: string): string => TOPIC_ROOM_PREFIX + channel + "/" + post;

/** room id 是 topic room 吗 (只看形状)。 */
export const isTopicRoomId = (id: string): boolean => parseTopicRoomId(id) !== undefined;

/** `topic:<T>/<P>` → {channel: T, post: P}; 带 `#slot` 的 target key 先剥掉 slot; 不是 = undefined。 */
export const parseTopicRoomId = (id: string): TopicRoomRef | undefined => {
  if (!id.startsWith(TOPIC_ROOM_PREFIX)) return undefined;
  const rest = id.slice(TOPIC_ROOM_PREFIX.length).split("#")[0] ?? "";
  const i = rest.indexOf("/");
  if (i <= 0 || i === rest.length - 1) return undefined;
  return { channel: rest.slice(0, i), post: rest.slice(i + 1) };
};

/** 按已知频道表拆分: 企微的 topic_id 实测可能含 `/` (如 CiDry…/juKcYSCISBAB), 纯按首个 `/` 拆会把
 *  频道截半、post 拼错, send_reply 被拒 682014。频道表 (channel-posts / 频道管家) 是唯一能定界的依据:
 *  取最长前缀匹配; 都不匹配才退回 parseTopicRoomId 的旧拆法。 */
export const parseTopicRoomIdWith = (id: string, channels: readonly string[]): TopicRoomRef | undefined => {
  if (!id.startsWith(TOPIC_ROOM_PREFIX)) return undefined;
  const rest = id.slice(TOPIC_ROOM_PREFIX.length).split("#")[0] ?? "";
  const hit = channels.filter((c) => !!c && rest.startsWith(c + "/") && rest.length > c.length + 1)
    .sort((a, b) => b.length - a.length)[0];
  if (hit) return { channel: hit, post: rest.slice(hit.length + 1) };
  return parseTopicRoomId(id);
};

/** topic room 的显示名: 「频道名 · 帖 xxxxxx」(频道没起名用 id 前 8 位; 帖用 post_id 末 6 位区分)。 */
export const topicRoomLabel = (ref: TopicRoomRef, channelName: string): string =>
  (channelName || ref.channel.replace(/^(feishu|slack):chat:/, "").slice(0, 8)) + " · 帖 " + ref.post.slice(-6);

// ── 外传输 (飞书 / Slack) 的话题 room ───────────────────────────────────────────
// 「容器 + 每个话题一个 room」是传输无关的概念: 企微频道 = `topic:<T>/<P>`, 飞书话题群 / Slack 线程 = `<ns>:thread:<C>/<root>`
// (传输自己的命名空间 id; 不复用 `topic:` —— transportOfRoomId 会把它判给企微适配器)。
// 容器自己没有 room: 它的「频道键」(管家绑定表 wrc.channel.steward 的键 / 引导状态键 / 开新话题的虚地址) 就是容器的 room id
// (`feishu:chat:<C>`), 与企微的 `chat:<topic_id>` 同一角色。
// parseTopicRoomId 仍只认企微 `topic:` —— 出站规划 (planOutbound / registryRoomOf) 靠它把「企微帖子」与「外传输话题」分开走。
const FOREIGN_NS = /^(feishu|slack):/;
const FOREIGN_THREAD = /^(feishu|slack):thread:([^/#]+)\/([^#]+)(?:#.*)?$/;

/** 带传输命名空间的 id (`feishu:…` / `slack:…`)。 */
export const isForeignId = (id: string): boolean => FOREIGN_NS.test(id);

/** `feishu:thread:<C>/<R>` → {channel: `feishu:chat:<C>` (容器的频道键), post: R}; 不是 = undefined。 */
export const parseForeignThreadId = (id: string): TopicRoomRef | undefined => {
  const m = FOREIGN_THREAD.exec(id);
  return m ? { channel: `${m[1]}:chat:${m[2]}`, post: m[3]! } : undefined;
};

/** 任一传输的话题 room (企微 `topic:` 或外传输 `<ns>:thread:`) → {频道键/topic_id, 帖}。 */
export const parseThreadRoomId = (id: string): TopicRoomRef | undefined => parseTopicRoomId(id) ?? parseForeignThreadId(id);

/** 「频道」的 base (频道管家 / 引导 / 开新帖的键): 企微裸 topic_id → `chat:<T>`; 外传输的频道键本身就是容器 room id, 原样。 */
export const channelBaseOf = (topic: string): string => (isForeignId(topic) ? topic : "chat:" + topic);

/** channelBaseOf 的逆: 外传输的容器 id 原样, `chat:<T>` → 裸 T; 都不是 = ""。 */
export const topicOfChannelBase = (base: string): string =>
  isForeignId(base) ? base : base.startsWith("chat:") ? base.slice("chat:".length) : "";

/** 外传输话题 room 的容器 chat id 与根消息 id (传输适配器内部寻址用)。 */
export const foreignThreadRoomId = (containerKey: string, root: string): string =>
  containerKey.replace(/^(feishu|slack):chat:/, "$1:thread:") + "/" + root;
