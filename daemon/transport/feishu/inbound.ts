// 飞书入站事件 → HumanLine (纯函数)。
//   im.message.receive_v1: https://open.feishu.cn/document/server-docs/im-v1/message/events/receive
//   消息内容结构:           https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content
// 约定:
//  - 群里 @ 在文本里是占位 `@_user_N` (N = mentions[].key), 这里换回 `@名字`, @ 机器人自己的整段剔除;
//  - 话题: 事件带 thread_id (或来自话题群 chat_type=topic_group) 才算话题消息, 根 = root_id (话题里第一条没有 root_id, 根就是它自己);
//  - 单聊 (p2p) 地址用发言人的 open_id (发单聊直接按 open_id 投), 话题不适用于单聊;
//  - 引用: parent_id 就是真消息 id (caps.replyToId), 但引用文本拿不到。
import type { Addr, HumanLine, MediaKind, MediaRef } from "../../../shared/transport.js";
import { makeAddr } from "./addr.js";
import type { LarkMention, LarkMessageEvent } from "./types.js";

export interface InboundCtx {
  /** 机器人自己的 open_id (启动时 GET /bot/v3/info 取); 取不到时退回按 botName 匹配。 */
  botOpenId?: string;
  botName?: string;
  /** 本实例的账号名; 缺 = 默认账号 (人 id 前缀 / 句柄 / 入站行据此盖章)。 */
  account?: string;
}

const parseJson = (s: string): Record<string, unknown> => {
  try {
    const o = JSON.parse(s) as unknown;
    return o && typeof o === "object" ? (o as Record<string, unknown>) : {};
  } catch { return {}; }
};
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export const isBotMention = (m: LarkMention, ctx: InboundCtx): boolean =>
  ctx.botOpenId ? m.id?.open_id === ctx.botOpenId : !!ctx.botName && m.name === ctx.botName;

/** 资源定位符: 下载接口要 message_id + file_key + type, 三样都塞进 ref / data, 让 MediaRef 自包含 (可落盘过 reload)。 */
const mediaRef = (messageId: string, key: string, type: "image" | "file", kind: MediaKind, name?: string): MediaRef => ({
  kind, ref: `${messageId}/${key}`, data: { type }, ...(name ? { name } : {}),
});

/** 文本里的 @ 占位 → 人话。 */
const resolveMentions = (text: string, mentions: LarkMention[], ctx: InboundCtx): string =>
  mentions
    .reduce((t, m) => t.split(m.key).join(isBotMention(m, ctx) ? "" : `@${m.name ?? m.id?.open_id ?? ""}`), text)
    .split("@_all").join("@所有人");

interface Body { text: string; files: MediaRef[] }

const postBody = (messageId: string, content: Record<string, unknown>, mentions: LarkMention[], ctx: InboundCtx): Body => {
  // 收到的富文本可能是 {title, content} 或按语言包一层 {zh_cn: {title, content}}
  const inner = Array.isArray(content.content) ? content : (Object.values(content).find((v) => v && typeof v === "object" && Array.isArray((v as { content?: unknown }).content)) as Record<string, unknown> | undefined) ?? {};
  const files: MediaRef[] = [];
  const lines = (Array.isArray(inner.content) ? (inner.content as unknown[]) : []).map((para) =>
    (Array.isArray(para) ? (para as Array<Record<string, unknown>>) : []).map((el) => {
      switch (el.tag) {
        case "text": return str(el.text);
        case "md": return str(el.text);
        case "a": return str(el.href) ? `[${str(el.text) || str(el.href)}](${str(el.href)})` : str(el.text);
        case "at": return str(el.user_id); // `@_user_N`, 下面统一换
        case "img": files.push(mediaRef(messageId, str(el.image_key), "image", "image")); return "";
        case "media": files.push(mediaRef(messageId, str(el.file_key), "file", "video")); return "";
        case "code_block": return `\n\`\`\`${str(el.language).toLowerCase()}\n${str(el.text)}\n\`\`\`\n`;
        case "hr": return "\n---\n";
        case "emotion": return `[${str(el.emoji_type)}]`;
        default: return "";
      }
    }).join(""),
  );
  const title = str(inner.title);
  return { text: resolveMentions([title && `**${title}**`, ...lines].filter(Boolean).join("\n"), mentions, ctx), files: files.filter((f) => !f.ref.endsWith("/")) };
};

/** 各类型消息 → 文本 + 附件。不认识的类型给一行占位, 不让人话悄悄消失。 */
export const bodyOf = (messageId: string, type: string, rawContent: string, mentions: LarkMention[], ctx: InboundCtx): Body => {
  const c = parseJson(rawContent);
  switch (type) {
    case "text": return { text: resolveMentions(str(c.text), mentions, ctx), files: [] };
    case "post": return postBody(messageId, c, mentions, ctx);
    case "image": return { text: "", files: [mediaRef(messageId, str(c.image_key), "image", "image")] };
    case "file": return { text: "", files: [mediaRef(messageId, str(c.file_key), "file", "file", str(c.file_name) || undefined)] };
    case "audio": return { text: "", files: [mediaRef(messageId, str(c.file_key), "file", "voice")] };
    case "media": return { text: "", files: [mediaRef(messageId, str(c.file_key), "file", "video", str(c.file_name) || undefined)] };
    default: return { text: `[飞书 ${type} 消息, 暂不支持解析]`, files: [] };
  }
};

const addrOfEvent = (ev: LarkMessageEvent, openId: string): Addr => {
  const m = ev.message;
  if (m.chat_type === "p2p") return { kind: "direct", chat: openId };
  // 话题群 (chat_type=topic_group) 里每条消息都属于某个话题: 没有 root_id 的就是新话题的第一条, 根是它自己 (哪怕事件没带 thread_id)。
  // 普通群里只有「在话题里回复」的才带 thread_id, 其余仍是群消息。
  return m.thread_id || m.chat_type === "topic_group" ? { kind: "thread", container: m.chat_id, root: m.root_id || m.message_id } : { kind: "group", chat: m.chat_id };
};

/** 入站事件 → HumanLine; 不是用户发的 / 缺发言人 = undefined (机器人互发不进 room)。 */
export const humanLineOf = (ev: LarkMessageEvent, ctx: InboundCtx = {}, now: number = Date.now()): HumanLine | undefined => {
  const m = ev.message;
  const openId = ev.sender?.sender_id?.open_id;
  if (!m || !openId || (ev.sender.sender_type && ev.sender.sender_type !== "user")) return undefined;
  const mentions = m.mentions ?? [];
  const body = bodyOf(m.message_id, m.message_type, m.content, mentions, ctx);
  const addr = addrOfEvent(ev, openId);
  const { humanId } = makeAddr(ctx.account);
  const acct = ctx.account ? { account: ctx.account } : {};
  const isDm = addr.kind === "direct";
  const bot = mentions.some((x) => isBotMention(x, ctx));
  const at = Number(m.create_time);
  return {
    transport: "feishu",
    ...acct,
    addr,
    isDm,
    sender: { id: humanId(openId) },
    msgId: m.message_id,
    at: Number.isFinite(at) && at > 0 ? at : now,
    text: body.text.replace(/[ \t]+\n/g, "\n").trim(),
    files: body.files,
    ...(m.parent_id ? { replyTo: { id: m.parent_id } } : {}),
    // 单聊里每句话都是对机器人说的
    mentionsBot: isDm || bot,
    mentionsOthers: mentions.filter((x) => !isBotMention(x, ctx) && x.id?.open_id).map((x) => humanId(x.id.open_id!)),
    handle: {
      transport: "feishu",
      ...acct,
      data: { chatId: m.chat_id, messageId: m.message_id, ...(addr.kind === "thread" ? { root: addr.root } : {}), ...(isDm ? { openId } : {}) },
    },
    raw: ev,
  };
};
