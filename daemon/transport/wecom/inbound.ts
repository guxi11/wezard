// 企微入站帧 → 中立 HumanLine (纯函数)。覆盖 text / image / mixed / file / video / voice; 其余 msgtype (stream / event / 未知) = undefined。
// 今天这些字段由 daemon/inbound.ts 的各 message.<type> 监听各读各的 (chatPrincipal / stripAt / atBot / quoteToText / create_time 秒毫秒),
// 这里收成一处, 下游不再见企微帧。inbound.ts 本节点不改。
//
// 不做的 (留给下游, 因为它们是策略不是归一): 「别的 corps 机器人的回复」(endsWithBotFooter) 的丢弃、`.name` 路由、allowFrom 门。
// 文件 / 视频 / 图片这里只给 MediaRef (不下载); 下载走 Transport.download。
import type { HumanLine, MediaRef, ReplyHandle } from "../../../shared/transport.js";
import { clone, msOf, type Frame } from "./frame.js";
import { mentionsBotIn, othersMentionedIn, stripBotMention, topicMention, type MentionCtx, type MentionScene } from "./mention.js";
import { wecomAddrOf } from "./addr.js";

export interface InboundCtx extends MentionCtx {
  now?: () => number;
  /** 命名企微账号: HumanLine / ReplyHandle 盖 account, 发话人 id 带命名空间 (`wecom@b2:<userid>`)。缺 = 默认账号 (一字不变)。 */
  account?: string;
  humanId?: (userid: string) => string;
}

interface Msg {
  msgid?: string; chatid?: string; chattype?: string; create_time?: number; msgtype?: string;
  from?: { userid?: string };
  compat_info?: { source?: string };
  quote?: Quote;
  text?: { content?: string };
  voice?: { content?: string };
  image?: { url?: string; aeskey?: string };
  file?: { url?: string; aeskey?: string };
  video?: { url?: string; aeskey?: string };
  mixed?: { msg_item?: Array<{ msgtype?: string; text?: { content?: string }; image?: { url?: string; aeskey?: string } }> };
}
interface Quote { msgtype?: string; text?: { content?: string }; voice?: { content?: string }; mixed?: Msg["mixed"] }

/** 企微入站帧 → 可序列化回话句柄 (占位气泡 open 时用; 内容形状只有本适配器懂)。inbound.ts 在没有 HumanLine 可取句柄的直连老路径 (client.on, 不经 sink) 也用它。 */
export const wecomHandleOf = (frame: Frame, account?: string): ReplyHandle => ({ transport: "wecom", ...(account ? { account } : {}), data: { frame: clone(frame) } });

/** 引用 → 一段文本 (≡ inbound.ts quoteToText): 文本 / 语音转写原样, 图 / 文件占位。 */
export const quoteText = (q: Quote | undefined): string => {
  if (!q) return "";
  if (q.msgtype === "text") return q.text?.content ?? "";
  if (q.msgtype === "voice") return q.voice?.content ?? "";
  if (q.msgtype === "mixed") return (q.mixed?.msg_item ?? []).map((it) => (it.msgtype === "text" ? it.text?.content ?? "" : "[图片]")).filter(Boolean).join(" ");
  if (q.msgtype === "image") return "[图片]";
  if (q.msgtype === "file") return "[文件]";
  return "";
};

/** 频道帖子 / 评论里的「回复」带的 quote 不是被回复的那条, 而是整篇帖子摘要 (频道名 / 发帖人 / … 回复 1..N) —— 不当引用。 */
const CHANNEL_POST_DIGEST = /^频道：[\s\S]*\n发帖人：/;

const sceneOf = (m: Msg): MentionScene => ({ group: m.chattype === "group" && !!m.chatid, channel: m.compat_info?.source === "channel" });

/** 附件 → MediaRef: ref = 下载 URL; data 是适配器私有的 {aeskey (解密), msgid + index (inbox 落盘名)}。 */
const mediaOf = (kind: MediaRef["kind"], c: { url?: string; aeskey?: string } | undefined, msgid: string, index = 0): MediaRef[] =>
  c?.url ? [{ kind, ref: c.url, data: { ...(c.aeskey ? { aeskey: c.aeskey } : {}), msgid, index } }] : [];

const VOICE_EMPTY = "[对方发来一段语音, 没有转写文本]";

/** 一帧里的 {正文 (@ 已剥) , 供 @ 判定的原始文本 , 附件}。 */
const contentOf = (m: Msg, c: MentionCtx, s: MentionScene, id: string): { text: string; raw: string; files: MediaRef[] } | undefined => {
  switch (m.msgtype) {
    case "text": {
      const raw = m.text?.content ?? "";
      return { text: stripBotMention(c, s, raw), raw, files: [] };
    }
    case "image": return { text: "", raw: "", files: mediaOf("image", m.image, id) };
    case "file": return { text: "", raw: "", files: mediaOf("file", m.file, id) };
    case "video": return { text: "", raw: "", files: mediaOf("video", m.video, id) };
    case "voice": {
      // 企微只给转写文本, 拿不到音频 —— 当文字走, 标明是转写 (可能有错字)。
      const heard = (m.voice?.content ?? "").trim();
      return { text: heard ? `[语音转写] ${stripBotMention(c, s, heard)}` : VOICE_EMPTY, raw: heard, files: [] };
    }
    case "mixed": {
      const items = m.mixed?.msg_item ?? [];
      const raw = items.filter((it) => it.msgtype === "text").map((it) => it.text?.content ?? "").join("\n");
      const text = items.filter((it) => it.msgtype === "text").map((it) => stripBotMention(c, s, it.text?.content ?? "")).filter(Boolean).join("\n");
      return { text, raw, files: items.filter((it) => it.msgtype === "image").flatMap((it, i) => mediaOf("image", it.image, id, i)) };
    }
    default: return undefined;
  }
};

/** 企微消息帧 (`message` 事件) → HumanLine; 不是人话类 msgtype / 缺 msgid / 缺发话人 = undefined。 */
export const humanLineOf = (frame: Frame, ctx: InboundCtx): HumanLine | undefined => {
  const m = frame.body as Msg | undefined;
  if (!m?.msgid || !m.from?.userid) return undefined;
  const scene = sceneOf(m);
  const got = contentOf(m, ctx, scene, m.msgid);
  if (!got) return undefined;
  const addr: HumanLine["addr"] = scene.group ? { kind: "group", chat: m.chatid! } : { kind: "direct", chat: m.from.userid };
  const quoted = quoteText(m.quote).trim();
  const others = othersMentionedIn(ctx, scene, got.raw);
  const digest = scene.channel || CHANNEL_POST_DIGEST.test(quoted);
  const handle = wecomHandleOf(frame, ctx.account);
  return {
    transport: "wecom",
    ...(ctx.account ? { account: ctx.account } : {}),
    addr,
    isDm: addr.kind === "direct",
    sender: { id: ctx.humanId ? ctx.humanId(m.from.userid) : m.from.userid },
    msgId: m.msgid,
    at: m.create_time ? msOf(m.create_time) : (ctx.now ?? Date.now)(),
    text: got.text,
    files: got.files,
    ...(quoted && !digest ? { replyTo: { text: quoted } } : {}),
    // 今天是先 addressesOthersOnly 丢弃、再 atBot: 被丢的那句 atBot 的「群里第一个 @token 就是机器人名」猜测会把 @别人 当成 @机器人,
    // 归一后两个字段不自相矛盾 —— 说给别人的话 mentionsBot=false; 没被丢的行两者与 inbound 现行判定一致。
    mentionsBot: others.length === 0 && mentionsBotIn(ctx, scene, got.raw),
    mentionsOthers: others,
    handle,
    raw: frame,
  };
};

// ── 频道帖 / 评论 (aibot_topic_event_callback 经 channel.ts 抓取后的人话) ────────────

/** channel.ts ChannelHuman 的结构子集 (不 import 它: 那是 daemon 模块, 这里只要字段)。 */
export interface TopicHuman {
  room: string; author: string; text: string; at: number; msgid: string;
  images?: string[]; files?: Array<{ path: string; name: string }>; mention?: "bot";
}

/** 频道人话 → HumanLine。附件已由 channel.ts 在事件时刻 (带 cookie) 落进 inbox, 所以 MediaRef.ref 直接是本地路径、不再需要下载;
 *  `topic:<T>/<P>` 的 room 反解成 thread 地址, 存量 chat:<opk…> 帖子 room 只能当群地址 (inboundRoom 钩子认得出它)。
 *  raw = 带 `${inline_mention:<id>}` 标记的原始 content (没有就传 text)。 */
export const humanLineOfTopic = (e: TopicHuman, raw: string, ctx: InboundCtx, channels: readonly string[] = []): HumanLine | undefined => {
  const a = wecomAddrOf(e.room, channels);
  const addr = a && a.kind !== "direct" ? a : undefined;
  if (!addr) return undefined;
  const mention = topicMention(ctx, raw, e.text, e.mention === "bot");
  return {
    transport: "wecom",
    addr,
    isDm: false,
    sender: { id: e.author },
    msgId: e.msgid,
    at: e.at,
    text: e.text,
    files: [
      ...(e.images ?? []).map((p): MediaRef => ({ kind: "image", ref: p })),
      ...(e.files ?? []).map((f): MediaRef => ({ kind: "file", ref: f.path, name: f.name })),
    ],
    ...mention,
  };
};
