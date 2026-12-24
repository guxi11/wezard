// 频道（topic）桥: SDK 1.0.7 的 dispatch 表里没有 aibot_topic_event_callback，
// 这一层在 SDK 丢掉帧之前接住它。
//
// 2026-11-27 起每个帖子一个 room、频道自己没有 room (docs/evolve/channel-topic-rooms.md):
// - 新帖 / 评论 / 频道 @ 都落 topicRoomOf(topic, post, opk?) —— 新口径 topic:<T>/<P>, 存量帖子 room
//   (chat:<opk…>) 与曾被 room_bind 的帖子源照旧 (channel-posts.ts §3.1 的解析顺序)。第一条事件就有 room,
//   不再「先落频道 room 等 host 判」。
// - @ 机器人的原生帧照旧由 inbound 送进帖子会话 (sourceRouteHook 落同一个 topic room);
//   同一句的 topic_at_bot 事件只用来学配对 (post_id ↔ opk ↔ topic_id) 与兜底。
// - 判官 (一次性 JSON 判定) 已删: 每个 room 一个常驻 perceptron, 由它决定激活谁
//   (shared/room.ts 的 activate 行); 这里只负责把话落进对的 room。
import { join } from "node:path";
import { generateReqId, type WSClient, type WsFrame } from "@wecom/aibot-node-sdk";
import type { Logger } from "pino";
import type { Config } from "../shared/config.js";
import { sleep } from "../shared/std.js";
import { BUILTIN_BOT_NAMES, hasBareMention, leadsWithName, mentionIds, mentionedOthers, mentionsSelf } from "../shared/mention-filter.js";
import { endsWithBotFooter } from "../shared/message-footer.js";
import { channelRefOf, learnChannel, learnChannelPost, postRefOf, topicRoomOf, type ChannelPostRef } from "./channel-posts.js";
import { parseTopicRoomId, type TopicRoomRef } from "../shared/topic-room.js";
import { expandHome } from "../shared/paths.js";
import { inboxName, saveToInbox, sniffExt } from "./media.js";
import { ChannelStore, type ChannelMsg } from "./channel-store.js";

const TOPIC_EVENT = "aibot_topic_event_callback";
const CMD_POST = "aibot_topic_send_post";
const CMD_REPLY = "aibot_topic_send_reply";
const CMD_GET_POSTS = "aibot_topic_get_post_list";
const CMD_GET_REPLIES = "aibot_topic_get_reply_list";
const CMD_SEARCH = "aibot_topic_search";
const CMD_SEARCH_RESULT = "get_search_result";

/** 已知 topic_id。sendMessage 用它区分「频道」和普通群 chatid。 */
const topics = new Set<string>();
/** 把 topic_id 登记为已知频道 (onTopic 里自动做; 导出给测试 / 显式注册面用)。 */
export const registerTopic = (topicId: string): void => { topics.add(topicId); };
/** 频道里最近一个说话的人；审批卡改投他的私聊，频道不支持按钮卡片。 */
const lastAsker = new Map<string, string>();
/** 频道里最近说话的人 (userid; 没有 = ""): Transport.cardTarget 把帖子里的卡改投他的单聊时问这里。 */
export const lastAskerOf = (topicId: string): string => lastAsker.get(topicId) ?? "";
/** 事件可能重投；msgid 去重表有界。 */
const seen = new Set<string>();
/** 企微原生入站已带上的频道 @ (aibot_msg_callback, compat_info.source=channel): asker → 到达记录。
 *  企微把频道里 @ 机器人的话**两路**同时推: 原生帧 (chatid = 该帖子自己的 opk… 群 id) 与
 *  topic_at_bot 事件 (topic_id = 频道)。原生帧由 inbound 记一笔, topic_at_bot 等一拍认领
 *  (一帧只抵一个事件); 等不到 (企微没推原生帧) 才由桥自己落一行, 兜底不丢话。 */
type NativeFrame = { at: number; chat: string; msgid: string };
const nativeFrames = new Map<string, NativeFrame[]>();
const NATIVE_WAIT_MS = 3000;
/** 原生帧可能比事件先到: 认领窗口往前放这么多。 */
const NATIVE_SKEW_MS = 2000;
/** 两路迟到配对的有效期 (ms): 兜底行 ↔ 迟到的原生帧、原生行 ↔ 迟到的兜底。 */
const CHANNEL_DEDUP_TTL_MS = 60_000;

// ── 频道同一句话的两路入站去重 ───────────────────────────────────────────
// 企微把频道里 @ 机器人的一句推两路: 原生帧 (aibot_msg_callback, compat_info.source=channel,
// chatid = 帖子的 opk 群) 与 topic_at_bot 事件。两路 msgid 不是同一个值 (各自一套哈希), 只能按
// (room, 发话人, 归一化正文) 1:1 配对: 兜底先落了行就登记待配对项, 迟到的原生帧命中即跳过;
// 原生帧先落了行同理。配对项消费即删, 连续两条相同的真话仍各落一行。
// 正文先剥零宽字符 (频道正文在 @ 占位符后留 U+200B, 原生帧没有) 再折叠空白。
export const normChannelText = (s: string): string =>
  s.replace(/[\u200B-\u200D\u2060\uFEFF]/g, "").replace(/\s+/g, " ").trim();
type PairPending = { room: string; author: string; norm: string; at: number; msgid?: string };
let pendingFallbacks: PairPending[] = [];
let pendingNatives: PairPending[] = [];
/** 已被 topic_at_bot 认领的原生帧 msgid → 认领时刻 (原生帧落行时据此不再登记待配对)。 */
const claimedNative = new Map<string, number>();
const prunePending = (list: PairPending[], now: number): PairPending[] => list.filter((x) => now - x.at <= CHANNEL_DEDUP_TTL_MS);
/** 频道兜底行 (topic_at_bot 没等到原生帧, 或评论/新帖事件) 已落账: 迟到的原生帧可据此去重。 */
export const noteChannelFallbackRow = (e: { room: string; author: string; text: string; at?: number }): void => {
  const now = e.at ?? Date.now();
  const norm = normChannelText(e.text);
  if (!norm) return;
  pendingFallbacks = [...prunePending(pendingFallbacks, now), { room: e.room, author: e.author, norm, at: now }];
};
/** 原生帧落行前调用: 命中待配对的兜底行 → 消费并返回 true (调用方跳过重复落行)。 */
export const takeChannelFallbackForNative = (e: { room: string; author: string; text: string; at?: number }): boolean => {
  const now = e.at ?? Date.now();
  const norm = normChannelText(e.text);
  if (!norm) return false;
  pendingFallbacks = prunePending(pendingFallbacks, now);
  const i = pendingFallbacks.findIndex((x) => x.room === e.room && x.author === e.author && x.norm === norm);
  if (i < 0) return false;
  pendingFallbacks = pendingFallbacks.filter((_, j) => j !== i);
  return true;
};
/** 原生帧已落行 (不是被 topic_at_bot 认领的那种): 登记待配对项, 迟到的频道兜底可据此跳过。 */
export const noteNativeRow = (e: { room: string; author: string; text: string; msgid?: string; at?: number }): void => {
  const now = e.at ?? Date.now();
  const msgid = e.msgid ?? "";
  if (msgid && (claimedNative.get(msgid) ?? 0) > 0) return;
  const norm = normChannelText(e.text);
  if (!norm) return;
  pendingNatives = [...prunePending(pendingNatives, now), { room: e.room, author: e.author, norm, at: now, ...(msgid ? { msgid } : {}) }];
};
/** 频道兜底落行前调用: 命中待配对的原生行 → 消费并返回 true (调用方跳过重复落行)。 */
export const takeNativeRowForFallback = (e: { room: string; author: string; text: string; at?: number }): boolean => {
  const now = e.at ?? Date.now();
  const norm = normChannelText(e.text);
  if (!norm) return false;
  pendingNatives = prunePending(pendingNatives, now);
  const i = pendingNatives.findIndex((x) => x.room === e.room && x.author === e.author && x.norm === norm);
  if (i < 0) return false;
  pendingNatives = pendingNatives.filter((_, j) => j !== i);
  return true;
};
/** topic_at_bot 认领了一条原生帧: 该帧不再算「待配对的迟到件」。 */
const markNativeClaimed = (msgid: string): void => {
  if (!msgid) return;
  const now = Date.now();
  for (const [id, t] of claimedNative) if (now - t > CHANNEL_DEDUP_TTL_MS) claimedNative.delete(id);
  claimedNative.set(msgid, now);
  pendingNatives = pendingNatives.filter((x) => x.msgid !== msgid);
};
/** inbound 收到原生频道帧时调: 记下发话人、帖子 chatid 与帧 msgid。 */
export const noteNativeChannelFrame = (asker: string, chat: string, opts: { msgid?: string; at?: number } = {}): void => {
  if (!asker) return;
  const at = opts.at ?? Date.now();
  const fresh = (nativeFrames.get(asker) ?? []).filter((n) => at - n.at < NATIVE_WAIT_MS + NATIVE_SKEW_MS);
  nativeFrames.set(asker, [...fresh, { at, chat, msgid: opts.msgid ?? "" }]);
};
/** 丢掉一条还没被认领的原生帧 (它已命中兜底行被跳过落行时用, 免得之后误被别的事件认领)。 */
export const forgetNativeChannelFrame = (msgid: string): void => {
  if (!msgid) return;
  for (const [asker, list] of nativeFrames) {
    const next = list.filter((n) => n.msgid !== msgid);
    if (next.length !== list.length) nativeFrames.set(asker, next);
  }
};
/** 认领一条 since 之后到达的原生帧 (认领即消耗); 没有 = undefined。 */
const takeNative = (asker: string, since: number): NativeFrame | undefined => {
  const list = nativeFrames.get(asker) ?? [];
  const i = list.findIndex((n) => n.at >= since);
  if (i < 0) return undefined;
  const hit = list[i]!;
  nativeFrames.set(asker, list.filter((_, j) => j !== i));
  markNativeClaimed(hit.msgid);
  return hit;
};
/** 最多等 waitMs 看原生帧到没到。 */
const awaitNative = async (asker: string, since: number, waitMs: number): Promise<NativeFrame | undefined> => {
  for (let left = waitMs; ; left -= 100) {
    const hit = takeNative(asker, since);
    if (hit || left <= 0) return hit;
    await sleep(100);
  }
};
/** 原生帧落行前统一判断: 命中兜底行 → 消费并清掉待认领的原生帧, 返回 true (跳过落行)。 */
export const dedupNativeChannelFrame = (e: { room: string; author: string; text: string; msgid?: string; at?: number }): boolean => {
  if (!takeChannelFallbackForNative(e)) return false;
  forgetNativeChannelFrame(e.msgid ?? "");
  return true;
};

const MENTION_RE = /\$\{inline_mention(?::[^}]*)?\}/g;
const FILE_RE = /\$\{inline_file(?::[^}]*)?\}/g;

const cleanContent = (s: unknown): string =>
  String(s ?? "").replace(MENTION_RE, "").replace(FILE_RE, "").trim();
const clip = (s: string, n = 300): string => (s.length > n ? s.slice(0, n) + "…" : s);

// ── 帖 / 评论里的媒体 ───────────────────────────────────────────────────
// 官方 PostInfo / ReplyInfo 的正文 (content) 只有 markdown, 图片与内嵌文件在**另一个字段**里:
// image_list[] / inline_file_list[] ({download_url, cookie_name, cookie_value}, 1 小时有效)。
// 2026-11-24 之前只读 content, 于是纯图片的帖 / 评论 text 为空 → 整条被丢 (人 12:30 那次的
// 「还看不到图吗」即此); 带字带图的只留字。现在事件时刻就带着 cookie 把图拉进 inbox,
// 行上带本地路径 —— 与群聊图片一个口径 (agent 按路径 Read)。
export type MediaRef = { url: string; cookieName?: string; cookieValue?: string };
export interface ChannelMedia {
  /** 已落 inbox 的本地绝对路径。 */
  images: string[];
  /** 内嵌文件: 本地路径 + 企微给的原文件名。 */
  files: Array<{ path: string; name: string }>;
}
const NO_MEDIA: ChannelMedia = { images: [], files: [] };
/** ChannelHuman 的媒体字段: 没有就不写 (账本行不为空字段多一截)。 */
const mediaOf = (m: ChannelMedia): Pick<ChannelHuman, "images" | "files"> => ({
  ...(m.images.length ? { images: m.images } : {}), ...(m.files.length ? { files: m.files } : {}),
});

/** 回包里有几份媒体 (纯读字段, 不下载) —— 日志与「空正文但有图」的判定用。 */
export const mediaCountOf = (item: unknown): { images: number; files: number } => {
  const it = item as { image_list?: unknown; inline_file_list?: unknown } | undefined;
  return {
    images: Array.isArray(it?.image_list) ? it.image_list.length : 0,
    files: Array.isArray(it?.inline_file_list) ? it.inline_file_list.length : 0,
  };
};

const cookieOf = (x: { cookie_name?: unknown; cookie_value?: unknown }): Pick<MediaRef, "cookieName" | "cookieValue"> =>
  x.cookie_name && x.cookie_value ? { cookieName: String(x.cookie_name), cookieValue: String(x.cookie_value) } : {};

const mediaRefsOf = (item: unknown): { images: MediaRef[]; files: Array<MediaRef & { name: string }> } => {
  const it = item as { image_list?: any[]; inline_file_list?: any[] } | undefined;
  const images = (Array.isArray(it?.image_list) ? it.image_list : [])
    .filter((m) => m?.download_url)
    .map((m) => ({ url: String(m.download_url), ...cookieOf(m) }));
  const files = (Array.isArray(it?.inline_file_list) ? it.inline_file_list : [])
    .filter((f) => f?.download_url)
    .map((f) => ({ url: String(f.download_url), ...cookieOf(f), name: String(f.file_name || "file") }));
  return { images, files };
};

/** 拉一份频道媒体: 普通 HTTPS GET + cookie (频道素材没有 aeskey, 不是长连接加密媒体,
 *  不能走 client.downloadFile)。失败只 warn —— 一条拉不到不该把整句话吞掉。 */
export const fetchMedia = async (ref: MediaRef, log: Logger, msgid: string): Promise<Buffer | undefined> => {
  try {
    const res = await fetch(ref.url, {
      headers: ref.cookieName && ref.cookieValue ? { cookie: ref.cookieName + "=" + ref.cookieValue } : {},
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) { log.warn({ msgid, status: res.status }, "channel media: http not ok"); return undefined; }
    return Buffer.from(await res.arrayBuffer());
  } catch (e) {
    log.warn({ msgid, err: (e as Error).message }, "channel media: download failed");
    return undefined;
  }
};

const downloadMedia = async (cfg: Config, log: Logger, item: unknown, msgid: string): Promise<ChannelMedia> => {
  const refs = mediaRefsOf(item);
  const n = mediaCountOf(item);
  if (!refs.images.length && !refs.files.length) {
    // debug 口径: 回包到底带没带媒体 (字段长度), 用来在真机上确认企微真的把图放在 image_list 里。
    if (n.images || n.files) log.warn({ msgid, ...n }, "channel media: refs unreadable (no download_url)");
    return NO_MEDIA;
  }
  const dir = expandHome(cfg.wrc.mirror.inboxDir);
  const images: string[] = [];
  const files: Array<{ path: string; name: string }> = [];
  let i = 0;
  for (const ref of refs.images) {
    const buf = await fetchMedia(ref, log, msgid);
    if (!buf) continue;
    const saved = saveToInbox(dir, inboxName(msgid, i++, "image" + sniffExt(buf)), buf);
    if ("reason" in saved) { log.warn({ msgid, reason: saved.reason }, "channel media: not saved"); continue; }
    images.push(saved.path);
  }
  for (const ref of refs.files) {
    const buf = await fetchMedia(ref, log, msgid);
    if (!buf) continue;
    const saved = saveToInbox(dir, inboxName(msgid, i++, ref.name), buf);
    if ("reason" in saved) { log.warn({ msgid, reason: saved.reason }, "channel media: not saved"); continue; }
    files.push({ path: saved.path, name: ref.name });
  }
  log.info({ msgid, ...n, savedImages: images.length, savedFiles: files.length }, "channel media saved");
  return { images, files };
};

const replyBody = (frame: unknown): any =>
  (frame as { body?: unknown } | undefined)?.body ?? frame;

const call = async (client: WSClient, cmd: string, body: unknown): Promise<any> => {
  // reply() 只是「带 cmd 的 WS 请求」；req_id 自造，服务端回执按它匹配。
  const frame = await (client as any).reply({ headers: { req_id: generateReqId("topic") } }, body, cmd);
  return replyBody(frame);
};

const fetchPost = async (client: WSClient, topicId: string, postId: string, log: Logger): Promise<any> => {
  const body = await call(client, CMD_GET_POSTS, { topic_id: topicId, type: 0, post_id_list: [postId] });
  if (body?.errcode) log.warn({ errcode: body.errcode, errmsg: body.errmsg, topicId, postId }, "channel get_post failed");
  const list = body?.post_list ?? body?.posts ?? [];
  return list[0] ?? body?.post ?? null;
};

const fetchReply = async (client: WSClient, topicId: string, postId: string, replyId: string, log: Logger): Promise<any> => {
  const body = await call(client, CMD_GET_REPLIES, { topic_id: topicId, post_id: postId, type: 0, reply_id_list: [replyId] });
  if (body?.errcode) log.warn({ errcode: body.errcode, errmsg: body.errmsg, topicId, postId, replyId }, "channel get_reply failed");
  const list = body?.reply_list ?? body?.replies ?? [];
  return list[0] ?? null;
};

const fetchRecent = async (client: WSClient, topicId: string, limit: number, log: Logger): Promise<any[]> => {
  const body = await call(client, CMD_GET_POSTS, { topic_id: topicId, type: 1, sort_type: 1, limit });
  if (body?.errcode) log.warn({ errcode: body.errcode, errmsg: body.errmsg, topicId }, "channel get_recent failed");
  const list = body?.post_list ?? [];
  return Array.isArray(list) ? list.slice().reverse() : [];
};

/** 本地缓存 (每个 topic 一个 jsonl), 懒初始化: 配置里的 stateDir / 保留策略变了就换一份。 */
let store: ChannelStore | undefined;
let storeKey = "";
/** 已经回填过的 topic —— 进程重启后重新算一次 (断线空窗期的事件本地没有)。 */
const backfilled = new Set<string>();

const ensureStore = (cfg: Config): ChannelStore | undefined => {
  const h = cfg.wrc.channel.history;
  if (!h.enabled) return undefined;
  const key = cfg.daemon.stateDir + "|" + h.keepDays + "|" + h.maxMessages;
  if (!store || storeKey !== key) {
    store = new ChannelStore({
      dir: join(expandHome(cfg.daemon.stateDir), "channels"),
      keepDays: h.keepDays,
      maxMessages: h.maxMessages,
    });
    storeKey = key;
    backfilled.clear();
  }
  return store;
};

/** 频道回包的时间戳单位不统一 (秒 / 毫秒都见过)。 */
const atOf = (t: unknown): number => {
  const n = Number(t ?? 0);
  if (!Number.isFinite(n) || n <= 0) return Date.now();
  return n > 1e12 ? n : n * 1000;
};

const authorOf = (creator: any): string => {
  const c = creator ?? {};
  return Number(c.type) === 1 ? "bot:" + String(c.aibotid ?? "?").slice(0, 10) : String(c.userid ?? "user");
};

const postMsg = (p: any, media: ChannelMedia = NO_MEDIA): ChannelMsg | undefined => {
  const id = String(p?.post_id ?? "");
  const text = cleanContent(p?.content);
  if (!id || (!text && !media.images.length && !media.files.length)) return undefined;
  return { id, kind: "post", postId: id, at: atOf(p?.create_time), author: authorOf(p?.creator), text,
    ...(media.images.length ? { images: media.images } : {}), ...(media.files.length ? { files: media.files } : {}) };
};

const replyMsg = (r: any, postId: string, media: ChannelMedia = NO_MEDIA): ChannelMsg | undefined => {
  const id = String(r?.reply_id ?? "");
  const text = cleanContent(r?.content);
  if (!id || (!text && !media.images.length && !media.files.length)) return undefined;
  return { id, kind: "reply", postId: String(r?.post_id ?? postId), at: atOf(r?.create_time), author: authorOf(r?.creator), text,
    ...(media.images.length ? { images: media.images } : {}), ...(media.files.length ? { files: media.files } : {}) };
};

/** 最近消息里活跃的其他机器人 (§6 邻居感知): bot:<id> → 条数, 自己 (selfBot) 已剔除。 */
export const botAuthors = (msgs: Array<ChannelMsg | undefined>, selfBot = ""): Array<{ id: string; n: number }> => {
  const self = selfBot ? "bot:" + selfBot.slice(0, 10) : "";
  const n = new Map<string, number>();
  for (const m of msgs) {
    const a = m?.author ?? "";
    if (!a.startsWith("bot:") || a === self || a === "bot:?") continue;
    n.set(a, (n.get(a) ?? 0) + 1);
  }
  return [...n.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 8)
    .map(([id, count]) => ({ id, n: count }));
};

/** 记一条进本地缓存: read_channel / 回填共用这一份。 */
const record = async (cfg: Config, topicId: string, msg: ChannelMsg | undefined): Promise<void> => {
  if (!msg) return;
  await ensureStore(cfg)?.append(topicId, msg);
};

/** 第一次见到的 topic 从官方补最近 N 条 —— reload / 断线空窗期的消息本地没有。 */
const backfill = async (client: WSClient, cfg: Config, log: Logger, topicId: string): Promise<void> => {
  const h = cfg.wrc.channel.history;
  const s = ensureStore(cfg);
  if (!s || !h.backfillOnBoot || backfilled.has(topicId)) return;
  backfilled.add(topicId);
  if ((await s.count(topicId)) >= h.mainPosts) return;
  const posts = await fetchRecent(client, topicId, h.mainPosts, log);
  for (const m of posts.map((p) => postMsg(p)).filter((x): x is ChannelMsg => !!x)) await s.append(topicId, m);
  log.info({ topicId, n: posts.length }, "channel history backfilled");
};

interface ChannelDeps { client: WSClient; cfg: Config; log: Logger }

/** 官方搜索: 两步 (search 出 jobid → get_search_result 取摘要), 摘要只是 ID, 正文按 post 再取一次。 */
const searchRemote = async (d: ChannelDeps, topicId: string, query: string, limit: number): Promise<ChannelMsg[]> => {
  const body = await call(d.client, CMD_SEARCH, { keyword_list: [query], topic_id_list: [topicId], limit });
  if (body?.errcode) {
    d.log.debug({ errcode: body.errcode, errmsg: body.errmsg, topicId }, "channel search rejected");
    return [];
  }
  const jobid = String(body?.jobid ?? "");
  if (!jobid) return [];
  const ids: string[] = [];
  for (let i = 0; i < 5 && ids.length < limit; i += 1) {
    const r = await call(d.client, CMD_SEARCH_RESULT, { jobid, topic_id: topicId, limit });
    if (r?.errcode) break;
    for (const x of r?.result_list ?? []) {
      const id = String(x?.post_id ?? "");
      if (id && !ids.includes(id)) ids.push(id);
    }
    if (!r?.has_more) break;
    await sleep(300);
  }
  if (!ids.length) return [];
  const b = await call(d.client, CMD_GET_POSTS, { topic_id: topicId, type: 0, post_id_list: ids.slice(0, Math.max(1, limit)) });
  const posts: any[] = b?.post_list ?? [];
  return posts.map((p) => postMsg(p)).filter((m): m is ChannelMsg => !!m);
};

/** 先本地 grep (便宜、立刻), 不够再走官方搜索 (语义索引只在服务端)。 */
const searchChannel = async (d: ChannelDeps, topicId: string, query: string, limit: number): Promise<ChannelMsg[]> => {
  if (!limit || !query) return [];
  const local = (await ensureStore(d.cfg)?.search(topicId, query, limit)) ?? [];
  if (local.length >= limit) return local;
  const seen = new Set(local.map((m) => m.id));
  const remote = (await searchRemote(d, topicId, query, limit)).filter((m) => !seen.has(m.id));
  return [...local, ...remote].slice(0, limit);
};

const stamp = (ms: number): string => {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return hh + ":" + mm;
};

/** read_channel 的一行: 正文 + 媒体 (图片 / 文件给本地路径, agent 直接 Read)。 */
const mediaTag = (m: ChannelMsg): string =>
  [...(m.images ?? []).map((p) => "[图: " + p + "]"), ...(m.files ?? []).map((f) => "[文件: " + f.name + " " + f.path + "]")].join(" ");
const renderLines = (list: ChannelMsg[]): string => list.map((m) => {
  const tag = mediaTag(m);
  return "[" + stamp(m.at) + "] " + m.author + ": " + clip(m.text, 400) + (tag ? " " + tag : "");
}).join("\n");

export interface ChannelReadReq { topic: string; query?: string; limit?: number; since?: number; until?: number }

/** read_channel 的守护进程侧: 本地缓存优先, 搜不到 / 没缓存才问官方。 */
export const readChannel = async (d: ChannelDeps, req: ChannelReadReq): Promise<{ ok: boolean; text: string }> => {
  const topicId = (parseTopicRoomId(req.topic.trim())?.channel ?? req.topic.replace(/^chat:/, "")).trim();
  if (!topicId) return { ok: false, text: "给一个频道: chat:<topic_id> / 裸 topic_id / 帖子 room id (topic:<频道>/<帖子>)" };
  const limit = Math.min(Math.max(Number(req.limit ?? 20) || 20, 1), 100);
  const query = (req.query ?? "").trim();
  if (query) {
    const hits = await searchChannel(d, topicId, query, limit);
    return { ok: true, text: hits.length ? "频道 " + topicId + " · 搜「" + query + "」· " + hits.length + " 条\n" + renderLines(hits) : "频道 " + topicId + " 没搜到「" + query + "」" };
  }
  const local = (await ensureStore(d.cfg)?.slice(topicId, { ...(req.since !== undefined ? { since: req.since } : {}), ...(req.until !== undefined ? { until: req.until } : {}), limit })) ?? [];
  const list = local.length
    ? local
    : (await fetchRecent(d.client, topicId, Math.min(limit, 20), d.log)).map((p) => postMsg(p)).filter((m): m is ChannelMsg => !!m);
  return { ok: true, text: list.length ? "频道 " + topicId + " · " + list.length + " 条\n" + renderLines(list) : "频道 " + topicId + " 没有读到消息 (没见过这个频道, 或还没缓存)" };
};

// 出站传输补丁必须早于 installResponseTracker 安装：tracker 会把当时的
// client.sendMessage / replyStream 抓成 orig*，晚装就绕过了频道分支。
/** base principal 是否是一个已登记的频道 (chat:<topic_id>)。 */
export const isTopicChat = (base: string): boolean =>
  base.startsWith("chat:") && topics.has(base.slice("chat:".length));

/** 频道 room 的出站: 一律发新帖 (send_post)。 */
/** 频道 room 的出站选择 (§2.3): 交代 / 回话挂在那条评论行上 (原话行带 post) → 评论回那个帖子;
 *  其余 (chat_say 主动说 / re 的不是评论) → 发新帖。选择编码在动作里, 不给工具加参数。
 *  postOf = 按消息 id 查那条原话行的频道 post_id (频道 room 的人话行带, 帖子 room 的行不带)。 */
export const channelOutboundOf = (
  row: { kind: string; re?: string[] },
  postOf: (id: string) => string | undefined,
): { action: "post" } | { action: "reply"; post: string } => {
  if (row.kind === "reply")
    for (const id of row.re ?? []) {
      const post = postOf(id);
      if (post) return { action: "reply", post };
    }
  return { action: "post" };
};

/** 频道出站带的素材 (已上传换来 media_id 的那种): 图片走 image_list, 其余走 inline_file_list
 *  (content 里必须出现对应的 `${inline_file:<placeholder>}`, 由 topicBody 补)。 */
export interface TopicMedia {
  imageIds?: string[];
  files?: Array<{ mediaId: string; name: string }>;
}

const topicBody = (content: string, media?: TopicMedia): Record<string, unknown> => {
  const files = media?.files ?? [];
  const inline = files.map((f, i) => ({ placeholder: "p" + (i + 1), media_id: f.mediaId }));
  const withInline = files.length
    ? content + "\n" + files.map((_, i) => "${inline_file:p" + (i + 1) + "}").join(" ")
    : content;
  const images = (media?.imageIds ?? []).map((id) => ({ media_id: id }));
  return { content: withInline, ...(images.length ? { image_list: images } : {}), ...(inline.length ? { inline_file_list: inline } : {}) };
};

/** send_post 的原始结果: 企微回的 body 原样带回 (调用方要从里面读 post_id; 字段名无真机证据, 见 postIdOfBody)。 */
export interface TopicPostResult {
  ok: boolean;
  errcode?: number;
  errmsg?: string;
  body: unknown;
}

/** 发新帖并把回包交回去。传输层抛错 (超时 / 断线) 照旧往上抛 —— 调用方据此报「发帖失败」。 */
export const sendTopicPostRaw = async (client: WSClient, log: Logger, topicId: string, content: string, media?: TopicMedia): Promise<TopicPostResult> => {
  const body = await call(client, CMD_POST, { topic_id: topicId, ...topicBody(content, media) });
  if (body?.errcode) {
    log.warn({ errcode: body.errcode, errmsg: body.errmsg, topicId }, "channel tool post rejected");
    return { ok: false, errcode: Number(body.errcode), errmsg: String(body.errmsg ?? ""), body };
  }
  log.info({ topicId, via: "post", len: content.length }, "channel tool sent");
  return { ok: true, body };
};

export const sendTopicPost = async (client: WSClient, log: Logger, topicId: string, content: string, media?: TopicMedia): Promise<"post"> => {
  await sendTopicPostRaw(client, log, topicId, content, media);
  return "post";
};

/** 帖子 room 的出站: 一律评论到根帖 (send_reply)。企微拒 (errcode) 时回 "rejected" —— 调用方决定回退。 */
export const sendTopicReply = async (client: WSClient, log: Logger, topicId: string, postId: string, content: string, media?: TopicMedia): Promise<"reply" | "rejected"> => {
  const body = await call(client, CMD_REPLY, { topic_id: topicId, post_id: postId, ...topicBody(content, media) });
  if (body?.errcode) {
    log.warn({ errcode: body.errcode, errmsg: body.errmsg, topicId, postId }, "channel tool reply rejected");
    return "rejected";
  }
  log.info({ topicId, postId, via: "reply", len: content.length }, "channel tool sent");
  return "reply";
};

/** 评论回帖, 被企微拒时回退发新帖 (2026-11-23 人报纠正: 没 @ 过机器人的帖子实测也能评论, 早先
 *  「只能评论 @ 过它的帖子」的说法不成立; 回退仅作真被拒的兜底, 不按 @ 与否预判。原先只 warn → 交代
 *  静默丢失)。fallback 是新帖正文 (通常带引用标注); 没给就用原正文。 */
export const sendTopicReplyOrPost = async (
  client: WSClient, log: Logger, topicId: string, postId: string, content: string, fallback?: string, media?: TopicMedia,
): Promise<"reply" | "post"> => {
  const r = await sendTopicReply(client, log, topicId, postId, content, media);
  if (r === "reply") return "reply";
  log.warn({ topicId, postId }, "channel reply rejected → fallback to post");
  await sendTopicPost(client, log, topicId, fallback ?? content, media);
  return "post";
};

/** installChannelTransport 抓下的**原始** replyStream (频道拦截层之下)。只给一个用途: 把频道帖里
 *  已经开出去的残留流 (finish=false 的「…」) 收口 —— 拦截层会把收口帧改判成评论, 收不了流。 */
const rawStreams = new WeakMap<object, (...args: any[]) => Promise<any>>();
export const rawReplyStream = (client: WSClient): ((...args: any[]) => Promise<any>) | undefined =>
  rawStreams.get(client as unknown as object);

export const installChannelTransport = (client: WSClient, log: Logger, cfg?: Config): void => {
  log.info("channel transport installed");
  const origSend = client.sendMessage.bind(client);
  // 帖子 room 的审批 / 提问卡投给谁: **一律问话人私聊**。
  // 曾经投该帖的 native 群 chatid (channel-posts 配对表里的 opk…) —— 企微收下 (errcode 0),
  // 但频道帖的评论区画不出模板卡片, 客户端把那帧渲染成一条「[不支持的内容]」, 既点不了又
  // 挂在帖下 (2026-12-05 / 12-07 / 12-08 三次人报「又发不支持的内容」, 每次都在一次
  // `batch flushed` 后几分钟内; 帖下评论全部是纯文本评论, 没有 stream / standalone)。
  // 单聊 (chatid = userid) 是 aibot 支持卡片的两种会话之一 (另一种是群), 点了照样按 reqId
  // 回到 approval, 交代仍评论回原帖。没有问话人就抛 —— 没送出去的卡绝不静默成功,
  // approval 会在评论区留一行「投递失败、未被放行」, 也不会再往帖下贴一条占位。
  const sendCardToTopic = (tr: TopicRoomRef, body: any): Promise<any> => {
    const asker = lastAsker.get(tr.channel) ?? "";
    if (asker) {
      log.info({ topicId: tr.channel, post: tr.post, asker }, "channel: card → asker DM (帖子评论区不能渲染卡片)");
      return origSend(asker, body);
    }
    log.error({ topicId: tr.channel, post: tr.post }, "channel: template_card has no deliverable asker");
    return Promise.reject(new Error(`topic_card_no_target:${tr.channel}/${tr.post}`));
  };
  // ── 出站：topic 不走群 chatid，改成频道新帖 ──
  (client as any).sendMessage = (chatid: string, body: any): Promise<any> => {
    // topic room (topic:<T>/<P>): 它不是群 chatid —— 审批卡投该帖 native 群 / 问话人私聊, 正文评论回根帖。
    // (目标 key 的 base = room id, 审批 / mirror 的通知都会把它原样递进来。)
    const tr = parseTopicRoomId(String(chatid));
    if (tr) {
      if (body?.msgtype === "template_card") {
        return sendCardToTopic(tr, body);
      }
      const text = body?.msgtype === "markdown" ? String(body.markdown?.content ?? "") : "";
      if (!text) {
        log.warn({ topicId: tr.channel, msgtype: body?.msgtype }, "channel: unsupported outbound");
        return Promise.resolve({ headers: { req_id: "" } } as WsFrame);
      }
      return sendTopicReply(client, log, tr.channel, tr.post, text).then(() => ({ headers: { req_id: "" } } as WsFrame));
    }
    // mirror 有时把 "chat:<topic>" 原样递进来；topic 集合里存的是裸 topic_id。
    const bare = String(chatid).replace(/^(user|chat|group):/, "");
    const topicId = topics.has(chatid) ? chatid : topics.has(bare) ? bare : "";
    if (!topicId) return origSend(chatid, body);
    // 存档频道 room (chat:<topic_id>): 审批卡改投问话人私聊, 点完结论仍回到频道。
    if (body?.msgtype === "template_card") {
      const asker = lastAsker.get(topicId);
      if (asker) {
        log.info({ topicId, asker }, "channel: card routed to asker DM");
        return origSend(asker, body);
      }
      log.error({ topicId }, "channel: template_card has no deliverable asker");
      return Promise.reject(new Error(`topic_card_no_target:${topicId}`));
    }
    const content = body?.msgtype === "markdown" ? String(body.markdown?.content ?? "") : "";
    if (!content) {
      log.warn({ topicId, msgtype: body?.msgtype }, "channel: unsupported outbound");
      return Promise.resolve({ headers: { req_id: "" } } as WsFrame);
    }
    // 存档频道 room (chat:<topic_id>) 只发新帖; 帖子 room 不走这里 (chat:<opk…> 不在 topics, 由 index 的
    // roomMirror 走 send_reply; topic:<T>/<P> 在上面)。
    return sendTopicPost(client, log, topicId, content).then(() => ({ headers: { req_id: "" } } as WsFrame));
  };
  // ── 频道场景完全不做 stream (人 2026-12-05 口径, 帖 77f552a5.23) ──
  // 频道帖的 stream 落在帖子原生的 aibot 会话里: 帖下看不到, 未收口时就是一条永不消失的「…」
  // 转圈气泡 (3.0.12 只是不再开占位气泡, 其余流式路径 —— 系统提示 / slash 轮的 ack 与收口 ——
  // 仍会走到这里)。
  // 判据是**目标**, 不是来源: mirror 的 turn 关联 stream 帧不带 compat_info.source=channel
  // (2026-12-05 真机: 09:37/09:40 两条「…」就是这么漏过来的), 只看来源会放过它们。目标 = 帧的
  // chatid 是频道帖的原生群 (配对表) / 帖子 room / 频道。凡命中: finish 的正文评论回根帖
  // (配对不上就发新帖), 中间帧 (ack / CoT 进度) 一律丢弃。群 / 微信 / 私聊不经过这个分支。
  const channelTargetOf = (frame: any): ChannelPostRef | undefined => {
    const chatid = String(frame?.body?.chatid ?? "");
    if (!chatid) return undefined;
    const direct = parseTopicRoomId(chatid) ?? parseTopicRoomId("chat:" + chatid);
    if (direct) return direct;
    if (!cfg) return undefined;
    const base = "chat:" + chatid.replace(/^chat:/, "");
    return postRefOf(cfg, base) ?? channelRefOf(cfg, base);
  };
  const origStream = typeof (client as any).replyStream === "function" ? (client as any).replyStream.bind(client) : undefined;
  if (origStream) rawStreams.set(client as unknown as object, origStream);
  (client as any).replyStream = (frame: any, streamId: string, content: string, finish?: boolean, ...rest: any[]): Promise<any> => {
    const ref = channelTargetOf(frame);
    if (!ref && frame?.body?.compat_info?.source !== "channel") {
      if (!origStream) return Promise.resolve({ headers: { req_id: "" } } as WsFrame);
      return origStream(frame, streamId, content, finish, ...rest);
    }
    const text = String(content ?? "").trim();
    if (!finish || !text) return Promise.resolve({ headers: { req_id: "" } } as WsFrame);
    if (ref?.post) {
      log.info({ topicId: ref.channel, post: ref.post, len: text.length }, "channel: stream finish → comment on root post");
      return sendTopicReplyOrPost(client, log, ref.channel, ref.post, text).then(() => ({ headers: { req_id: "" } } as WsFrame));
    }
    if (ref?.channel) {
      log.info({ topicId: ref.channel, len: text.length }, "channel: stream finish without root post → new post");
      return sendTopicPost(client, log, ref.channel, text).then(() => ({ headers: { req_id: "" } } as WsFrame));
    }
    log.warn({ chatid: frame?.body?.chatid, len: text.length }, "channel: stream finish on an unmapped channel post dropped");
    return Promise.resolve({ headers: { req_id: "" } } as WsFrame);
  };
  // replyStreamWithCard 是同一层上的第二条流式口 (mirror 带工具详情卡的收口): 卡本身发帖子原生群
  // (按钮在那儿才点得动), 流不落到原生 aibot 会话 —— 否则收口后再多一条卡片气泡/「…」。
  const origStreamCard = typeof (client as any).replyStreamWithCard === "function" ? (client as any).replyStreamWithCard.bind(client) : undefined;
  (client as any).replyStreamWithCard = (frame: any, streamId: string, content: string, finish?: boolean, options?: any): Promise<any> => {
    const ref = channelTargetOf(frame);
    if (!ref) {
      if (!origStreamCard) return Promise.resolve({ headers: { req_id: "" } } as WsFrame);
      return origStreamCard(frame, streamId, content, finish, options);
    }
    const text = String(content ?? "").trim();
    const card = options?.templateCard;
    if (!finish) return Promise.resolve({ headers: { req_id: "" } } as WsFrame);
    const done = text
      ? (ref.post
        ? sendTopicReplyOrPost(client, log, ref.channel, ref.post, text)
        : sendTopicPost(client, log, ref.channel, text))
      : Promise.resolve();
    if (!card) return done.then(() => ({ headers: { req_id: "" } } as WsFrame));
    return done
      .then(() => sendCardToTopic({ channel: ref.channel, post: ref.post }, { msgtype: "template_card", template_card: card }))
      .then(() => ({ headers: { req_id: "" } } as WsFrame));
  };
};

export interface ChannelHuman {
  /** 落进哪个 room: topic:<T>/<P> (新口径) 或存量帖子 room (chat:<opk…> / 曾被 room_bind 的承载 room)。
   *  行不带 post / src —— room 自己就是那个帖子。 */
  room: string;
  author: string;
  text: string;
  at: number;
  msgid: string;
  /** 已落 inbox 的图片路径 (纯图片的人话 text 为空, 靠它落行)。 */
  images?: string[];
  /** 内嵌文件: 本地路径 + 原名。 */
  files?: Array<{ path: string; name: string }>;
  /** 人 @ 了机器人 (等同点名 host)。 */
  mention?: "bot";
}

export interface ChannelFacts {
  /** topic_at_bot 等原生帧认领的时长 (ms); 缺省 3000, 测试注入短值。 */
  nativeWaitMs?: number;
  /** 人话落 room (入站写账本的唯一出口)。room 不在由 ingest 开 (founder = 频道 host 身份在本 room 的实例)。 */
  ingest?: (e: ChannelHuman) => void;
  /** (频道, 帖子, opk?) → 落哪个 room (topicRoomOf 的接线: 索引 / 账本由 daemon 注入)。
   *  缺省 = 不看索引与账本, 只按配对表 + 新口径 (测试桩 / 旧接线)。 */
  roomFor?: (topicId: string, postId: string, opk?: string) => string;
  /** 这个 post_id 是机器人自己刚发的新帖 (channelNewPost 记的最近自发集合): 它的 topic_event 不当人话落行。 */
  selfPost?: (postId: string) => boolean;
  /** 原生帧刚与 topic_at_bot 配上了对 (新学到映射): 配对落定后的自愈口子 (清理误生的引导幽灵房)。 */
  paired?: (opk: string, topicId: string, postId: string) => void;
}

export const installChannelEvents = (client: WSClient, cfg: Config, log: Logger, facts?: ChannelFacts): void => {
  const wsm = (client as any).wsManager;
  if (!wsm || typeof wsm.handleFrame !== "function") {
    log.warn("channel: wsManager.handleFrame unavailable; topic events will be ignored");
    return;
  }

  /** 帖级闩锁 (topic room / post → 已闩锁): 本帖出现过明确 @ 别人 (非本机器人) 的消息后, 之后没明确
   *  @ 本机器人的消息都不进 monitor, 直到出现明确 @ wezard 的消息才解除。内存态 (与 `seen` 同口径):
   *  daemon 重启后从「未闩锁」重新积累 —— 跨重启的持久化不做, 见 CHANGELOG 遗留。 */
  const latched = new Set<string>();
  const latchOf = (room: string, on: boolean): void => {
    if (on) latched.add(room);
    else latched.delete(room);
    if (latched.size > 3000) latched.delete(latched.values().next().value!);
  };

  /** 落一行人话; 没有 ingest (旧接线 / 测试桩) 就只记日志 —— 静默丢话是不允许的。 */
  const ingest = (e0: ChannelHuman, rawContent = ""): void => {
    // 别的 wezard 机器人的回复 (每条出站气泡都以 `[✦](…/role?id=…)` 收尾) 不是人说的话: 不落行、
    // 不激活任何 wizard。频道里的机器人回复多数已在 onTopic 按 `!asker` 跳过, 这一层兜住带 userid 的那种。
    if (endsWithBotFooter(e0.text)) {
      log.info({ room: e0.room, msgid: e0.msgid }, "channel: 其他机器人的回复 (wezard 出站收尾), 不激活任何 wizard");
      return;
    }
    // 非 @ 机器人的帖子 / 评论里 @ 了别人 → 不是说给我们的, 在落行 (= 进 perceptron / 催生 topic room) 之前丢掉,
    // 只记一条 info; 频道历史 (record) 照记。topic_at_bot 的兜底行带 mention:"bot", 不判。
    // 判据不 fail-open: 机器人名 = 内置名 + `wrc.botNames`, 后者没配也照样拦 (没人叫得出名字就不是冲我们来的)。
    // 开头点了 `.name` 放行; `@` 后是路径 / 扩展名形状 / 代码里的 @ 由 mentionedOthers 自己剔掉。
    // 频道正文里的 `${inline_mention:<id>}` 结构化标记 (cleanContent 已剥成空) 带着 id: 点的是本机器人
    // (cfg.bot.botId) = 目标明确, 等同 mention:"bot" —— 直达 host, 不再交给 perceptron 判「指不指向自己」;
    // 只有别人的 id = 说给别人的, 丢弃; 裸标记 (没 id) 说不清点的是谁, 照旧丢弃。
    // 帖级闩锁: 明确 @ 别人 → 闩上; 之后无明确 @ 本机器人的消息一律丢, 只有明确 @ wezard (或 @全员)
    // 才解除。`.name` / @别人 / 裸标记都不解除; 首条帖文与后续评论同一个 room, 所以闩锁按 room 记。
    const botNames = [...BUILTIN_BOT_NAMES, ...(cfg.wrc.botNames ?? [])];
    const ids = mentionIds(rawContent);
    const selfMention = !!cfg.bot.botId && ids.includes(cfg.bot.botId);
    const e: ChannelHuman = selfMention && e0.mention !== "bot" ? { ...e0, mention: "bot" } : e0;
    const lead = leadsWithName(e.text);
    if (e.mention === "bot" || (!lead && (selfMention || mentionsSelf(botNames, e.text)))) {
      // 明确 @ 了本机器人: 放行, 并解除本帖闩锁。
      latchOf(e.room, false);
    } else if (!lead) {
      const others = ids.length
        ? ids.filter((id) => id !== cfg.bot.botId)
        : hasBareMention(rawContent) ? ["<inline_mention>"]
          : mentionedOthers(botNames, e.text);
      if (others.length) {
        latchOf(e.room, true);
        log.info({ room: e.room, msgid: e.msgid, others, structured: ids.length > 0 }, "channel: @ 了别人而非本机器人, 不进 monitor (丢弃, 本帖闩锁)");
        return;
      }
      if (latched.has(e.room)) {
        log.info({ room: e.room, msgid: e.msgid }, "channel: 本帖已闩锁 (曾 @ 别人), 无 @ 本机器人的消息不进 monitor (丢弃)");
        return;
      }
    }
    if (!facts?.ingest) {
      log.warn({ room: e.room, msgid: e.msgid }, "channel: no room ingest wired, message not delivered");
      return;
    }
    log.info({ room: e.room, msgid: e.msgid, len: e.text.length, mention: e.mention }, "channel rx");
    facts.ingest(e);
  };
  const roomFor = (topicId: string, postId: string, opk?: string): string =>
    facts?.roomFor?.(topicId, postId, opk)
    ?? topicRoomOf({ cfg, topic: topicId, post: postId, ...(opk ? { opk } : {}), roomOfSource: () => undefined, roomExists: () => false });

  const onTopic = async (frame: any): Promise<void> => {
    const body = frame?.body ?? {};
    const ev = body.event ?? {};
    const topicId = String(body.topic_id ?? "");
    const from = body.from ?? {};
    const asker = String(from.userid ?? "");
    const at = Number(body.create_time ?? 0) * 1000 || Date.now();
    const recvAt = Date.now();
    if (!topicId) return;
    registerTopic(topicId);
    if (asker) lastAsker.set(topicId, asker);
    // 频道没有 room, 只记「已知频道」名单 (引导 / 绑定 / 图上框标题认频道靠它)。
    learnChannel(cfg, topicId);
    // 第一次见到的频道从官方补最近 N 条 (reload / 断线空窗期的事件本地没有)。
    void backfill(client, cfg, log, topicId).catch((e: Error) => log.warn({ err: e.message, topicId }, "channel backfill failed"));
    log.info({ topicId, type: ev.eventtype, postId: ev.topic_event?.post_id ?? ev.topic_reply_event?.post_id ?? ev.topic_at_bot?.post_id, asker }, "channel event");

    if (ev.eventtype === "topic_at_bot") {
      const postId = String(ev.topic_at_bot?.post_id ?? "");
      const replyId = String(ev.topic_at_bot?.reply_id ?? "");
      const msgid = String(body.msgid ?? postId);
      if (!postId || !msgid) return;
      if (seen.has(msgid)) return;
      seen.add(msgid);
      if (seen.size > 3000) seen.delete(seen.values().next().value!);
      const since = recvAt - NATIVE_SKEW_MS;
      const learnPair = (opkChat: string): void => {
        // 配上的这一对就是「帖子 → 频道」的唯一判据 (原生帧里没有频道标识)。
        if (learnChannelPost(cfg, opkChat, topicId, postId)) {
          log.info({ topicId, post: opkChat }, "channel post learned");
          try { facts?.paired?.(opkChat, topicId, postId); } catch (e) { log.warn({ err: (e as Error).message, post: opkChat }, "channel paired hook failed"); }
        }
      };
      const native = await awaitNative(asker, since, facts?.nativeWaitMs ?? NATIVE_WAIT_MS);
      if (native) {
        // 原生帧已把这句话投给帖子会话 (= 帖子 room 的那条人话); 桥只记账。
        learnPair(native.chat);
        log.info({ topicId, postId, msgid, nativeChat: native.chat }, "channel at_bot: carried by native frame, bridge skip");
        // 人明确 @ 了本机器人 —— 即便这句话不走 ingest, 也要解除本帖闩锁 (否则之后的普通消息继续被丢)。
        latchOf(roomFor(topicId, postId), false);
        await record(cfg, topicId, postMsg(await fetchPost(client, topicId, postId, log)));
        if (replyId) await record(cfg, topicId, replyMsg(await fetchReply(client, topicId, postId, replyId, log), postId));
        return;
      }
      const post = await fetchPost(client, topicId, postId, log);
      const reply = replyId ? await fetchReply(client, topicId, postId, replyId, log) : null;
      if (!post) log.warn({ topicId, postId }, "channel: post content not found");
      const hit = reply ?? post;
      const media = await downloadMedia(cfg, log, hit, msgid);
      await record(cfg, topicId, postMsg(post, reply ? NO_MEDIA : media));
      if (reply) await record(cfg, topicId, replyMsg(reply, postId, media));
      const text = cleanContent(hit?.content) || "（在频道里 @ 了你，没有正文）";
      // 等原生帧的那几秒过后它才到 (常发生在上面抓正文期间): 再认领一次再决定兜底 ——
      // 实测原生帧可比事件晚 3–11s, 单靠 awaitNative 的窗口会把同一句话落两遍。
      const late = takeNative(asker, since);
      if (late) {
        learnPair(late.chat);
        log.info({ topicId, postId, msgid, nativeChat: late.chat }, "channel at_bot: carried by native frame (late), bridge skip");
        latchOf(roomFor(topicId, postId), false);
        return;
      }
      // 兜底: 企微没推原生帧 → 桥自己落一行, 与原生路径同一个 topic room; 这一路是 topic_at_bot
      // (人 @ 了机器人), 一样记 mention:"bot" —— 直达 host, 不交给 room 的 perceptron。
      ingest({ room: roomFor(topicId, postId), author: asker, text, at, msgid, mention: "bot", ...mediaOf(media) });
      return;
    }

    if (ev.eventtype === "topic_event" && Number(ev.topic_event?.type ?? 0) === 1) {
      const postId = String(ev.topic_event?.post_id ?? "");
      const msgid = String(body.msgid ?? postId);
      if (!postId || !msgid) return;
      if (seen.has(msgid)) {
        log.info({ topicId, postId, msgid }, "channel topic_event skipped: seen");
        return;
      }
      if (!asker) {
        log.info({ topicId, postId, msgid }, "channel topic_event skipped: bot-authored");
        return;
      }
      seen.add(msgid);
      if (seen.size > 3000) seen.delete(seen.values().next().value!);
      // 双保险 (主判据是上面的 !asker): 自己刚发的新帖 —— 话已经由 chat_say 记进它的 room 了。
      if (facts?.selfPost?.(postId)) {
        log.info({ topicId, postId, msgid }, "channel topic_event skipped: self-posted");
        return;
      }
      const post = await fetchPost(client, topicId, postId, log);
      const media = await downloadMedia(cfg, log, post, msgid);
      await record(cfg, topicId, postMsg(post, media));
      const text = cleanContent(post?.content);
      if (!text && !media.images.length && !media.files.length) return;
      // 没被 @ 的新帖: 它自己 room 的第一行人话 (room 不在就开); 不 @ 机器人就不过 host, 由 perceptron 判激活。
      ingest({ room: roomFor(topicId, postId), author: asker, text, at, msgid, ...mediaOf(media) }, String(post?.content ?? ""));
      return;
    }

    if (ev.eventtype === "topic_reply_event" && Number(ev.topic_reply_event?.type ?? 0) === 1) {
      const postId = String(ev.topic_reply_event?.post_id ?? "");
      const replyId = String(ev.topic_reply_event?.reply_id ?? "");
      const msgid = String(body.msgid ?? replyId);
      if (!postId || !replyId || !msgid) return;
      if (seen.has(replyId) || !asker) {
        log.info({ topicId, postId, replyId, msgid, asker }, "channel topic_reply_event skipped");
        return;
      }
      seen.add(replyId);
      if (seen.size > 3000) seen.delete(seen.values().next().value!);
      const reply = await fetchReply(client, topicId, postId, replyId, log);
      const media = await downloadMedia(cfg, log, reply, msgid);
      await record(cfg, topicId, replyMsg(reply, postId, media));
      const text = cleanContent(reply?.content);
      if (!text && !media.images.length && !media.files.length) return;
      // 评论: 落它所属帖子的 room (不再需要先配对出 opk)。
      ingest({ room: roomFor(topicId, postId), author: asker, text, at, msgid, ...mediaOf(media) }, String(reply?.content ?? ""));
      return;
    }

    log.debug({ type: ev.eventtype, topicId }, "channel event ignored");
  };

  // 先接住原始帧，再交给 SDK 原来的 handleFrame（普通群 / 单聊不受影响）。
  // 注意不能包 onMessage: WSManager.handleFrame 的未知帧分支根本不会调它。
  const prev = wsm.handleFrame.bind(wsm);
  wsm.handleFrame = (frame: any) => {
    if (frame?.cmd === TOPIC_EVENT) {
      void onTopic(frame).catch((e: Error) => log.warn({ err: e.message }, "channel event failed"));
      return;
    }
    prev(frame);
  };
};
