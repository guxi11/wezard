// 【过渡: 只剩出站半边】微信的入站 (人话 / 回菜单数字 → 卡片点击) 已由 daemon/transport/weixin 的传输适配器经 registry 的 sink 接管,
// 出站 (registry.send / sendCard) 也走适配器; 这里只为还直接 `ws.client.sendMessage(chatid)` / `replyStream(帧)` 的旧调用方 (outbound.ts deliverToChat、
// tasks.ts、claim.ts、频道 / me-room 旧路径、POST /card) 保留「chatid 是已绑定的 wx_… 就走微信」的分流 —— 它们迁完这个文件整个删。
// 原来的说明:
// 把微信 ClawBot 接到 aibot WSClient 上的分流层 —— 原地包装, 与 last-response 的
// installResponseTracker 同一个做法。
//
// 为什么不另起「通道」抽象: 出站有几十处直接 `client.sendMessage(chatid, …)` /
// `client.replyStream(frame, …)`, 入站是 `client.on("message.text", …)`。在这一个缝上分流,
// mirror-bridge / approval / ask / tasks / inbound 一行都不用知道微信存在:
//   出站 — chatid 是已绑定的 `wx_…`, 或帧 req_id 以 `wx:` 开头 → 走微信 (markdown 降纯文本,
//          流式中间帧只亮「正在输入」, 卡片降成编号菜单); 其余原样交给 aibot。
//   入站 — 微信消息翻成 aibot 形状的帧 `client.emit(...)`; 人回菜单数字 → 合成同一个
//          `event.template_card_event`, 审批 / 提问 / 计划选择的处理器原样认。
// 装在 installResponseTracker **之前** (内层): tracker 的空消息 gate 和 last-response 记录照样
// 覆盖微信; tracker 只对微信 chat 不等企微长连接 (它注入的 ownTransport 谓词)。
import type { WSClient, WsFrame, TemplateCard } from "@wecom/aibot-node-sdk";
import type { Logger } from "pino";
import { renderCard, renderAck, choicesOf, mintCode, wxMarkdown, WX_REQ as REQ, type Choices } from "../shared/wx-text.js";
import { getPending } from "./pending.js";
import type { Weixin } from "./weixin.js";

const CARD_TTL_MS = 24 * 3600_000;

/** `tracked`: 发卡时 task_id 在待决表里 (审批 / 提问 / 计划卡都是) —— 之后它不在了就是已了结,
 *  不管是谁了结的 (超时、CLI 先答、⏱ 窗口自动放行、/ask) —— 那些路径都不改卡, 等不到 updateTemplateCard。 */
interface OpenCard { code: string; taskId: string; choices: Choices; cardType: string; at: number; tracked: boolean }

/** `wx:<chatId>:<n>` → chatId; 不是微信帧返回 undefined。 */
const chatOfFrame = (frame: unknown): string | undefined => {
  const id = (frame as WsFrame | undefined)?.headers?.req_id;
  return typeof id === "string" && id.startsWith(REQ) ? id.slice(REQ.length).split(":")[0] : undefined;
};
// SDK 的事件表是强类型的; 合成帧要按名字随意发, 走一个宽口。
type LooseEmit = (event: string, frame: WsFrame) => boolean;
const ack = (reqId: string): WsFrame => ({ headers: { req_id: reqId }, errcode: 0, errmsg: "ok" });

export interface WeixinPort {
  /** 当前挂着、等人回数字的卡片 (rolepage / `/wx` 列表用)。 */
  openCards: (chatId: string) => OpenCard[];
}

export const installWeixinPort = (client: WSClient, wx: Weixin, log: Logger): WeixinPort => {
  const cards = new Map<string, OpenCard[]>();
  const live = (chatId: string): OpenCard[] => {
    const now = Date.now();
    const xs = (cards.get(chatId) ?? []).filter((c) => now - c.at < CARD_TTL_MS && (!c.tracked || !!getPending(c.taskId)));
    cards.set(chatId, xs);
    return xs;
  };
  let seq = 0;
  const reqId = (chatId: string): string => `${REQ}${chatId}:${Date.now().toString(36)}${(seq++).toString(36)}`;

  const isWx = (chatId: string | undefined): chatId is string => !!chatId && wx.owns(chatId);

  // ── 出站 ──
  const text = (chatId: string, md: string): void => {
    const out = wxMarkdown(md);
    if (out) wx.send(chatId, out);
  };
  const card = (chatId: string, c: TemplateCard): void => {
    const choices = choicesOf(c);
    const taskId = c.task_id ?? "";
    // 同一 task_id 重发 (reload 续接、改卡重推) 顶替旧条目, 沿用旧短码 —— 人手里那张菜单仍然作数。
    const open = live(chatId);
    const prev = taskId ? open.find((x) => x.taskId === taskId) : undefined;
    const code = prev?.code ?? mintCode(new Set(open.map((x) => x.code)));
    if (choices.kind !== "none") {
      cards.set(chatId, [...open.filter((x) => x !== prev), { code, taskId, choices, cardType: c.card_type, at: Date.now(), tracked: !!taskId && !!getPending(taskId) }]);
    }
    wx.send(chatId, renderCard(c, code), { card: true });
  };
  const body = (chatId: string, b: Record<string, unknown>): void => {
    const t = b.msgtype;
    if (t === "markdown") return text(chatId, String((b.markdown as { content?: string })?.content ?? ""));
    if (t === "template_card") return card(chatId, b.template_card as TemplateCard);
    if (t === "stream") {
      const st = b.stream as { content?: string; finish?: boolean };
      return st.finish ? (wx.typing(chatId, false), text(chatId, st.content ?? "")) : wx.typing(chatId, true);
    }
    log.warn({ chatId, msgtype: t }, "weixin port: unsupported outbound msgtype — dropped");
  };

  const orig = {
    sendMessage: client.sendMessage.bind(client),
    reply: client.reply.bind(client),
    replyStream: client.replyStream.bind(client),
    replyStreamNonBlocking: client.replyStreamNonBlocking.bind(client),
    replyStreamWithCard: client.replyStreamWithCard.bind(client),
    replyTemplateCard: client.replyTemplateCard.bind(client),
    updateTemplateCard: client.updateTemplateCard.bind(client),
    replyWelcome: client.replyWelcome.bind(client),
    replyMedia: client.replyMedia.bind(client),
    sendMediaMessage: client.sendMediaMessage.bind(client),
    hasPendingReplyAck: client.hasPendingReplyAck.bind(client),
    downloadFile: client.downloadFile.bind(client),
  };

  client.sendMessage = async (chatid, b) => (isWx(chatid) ? (body(chatid, b as unknown as Record<string, unknown>), ack(reqId(chatid))) : orig.sendMessage(chatid, b));
  client.reply = async (frame, b, cmd) => {
    const c = chatOfFrame(frame);
    return isWx(c) ? (body(c, b as Record<string, unknown>), ack(frame.headers.req_id)) : orig.reply(frame, b, cmd);
  };
  const stream = (c: string, content: string, finish?: boolean): void => {
    if (finish) { wx.typing(c, false); text(c, content); } else wx.typing(c, true);
  };
  client.replyStream = async (frame, id, content, finish, msgItem, feedback) => {
    const c = chatOfFrame(frame);
    return isWx(c) ? (stream(c, content, finish), ack(frame.headers.req_id)) : orig.replyStream(frame, id, content, finish, msgItem, feedback);
  };
  client.replyStreamNonBlocking = async (frame, id, content, finish, msgItem, feedback) => {
    const c = chatOfFrame(frame);
    return isWx(c) ? (stream(c, content, finish), ack(frame.headers.req_id)) : orig.replyStreamNonBlocking(frame, id, content, finish, msgItem, feedback);
  };
  client.replyStreamWithCard = async (frame, id, content, finish, options) => {
    const c = chatOfFrame(frame);
    if (!isWx(c)) return orig.replyStreamWithCard(frame, id, content, finish, options);
    stream(c, content, finish);
    if (options?.templateCard) card(c, options.templateCard);
    return ack(frame.headers.req_id);
  };
  client.replyTemplateCard = async (frame, c0, feedback) => {
    const c = chatOfFrame(frame);
    return isWx(c) ? (card(c, c0), ack(frame.headers.req_id)) : orig.replyTemplateCard(frame, c0, feedback);
  };
  // 点击 (数字回复) 之后的改卡 → 一行回执, 并把这张卡从待答表里摘掉。
  client.updateTemplateCard = async (frame, c0, userids) => {
    const c = chatOfFrame(frame);
    if (!isWx(c)) return orig.updateTemplateCard(frame, c0, userids);
    // 查原表而不是 live(): 点击一 resolve, 这张卡就已不在待决表里了, 回执还要用它的短码。
    const open = cards.get(c) ?? [];
    const hit = open.find((x) => x.taskId && x.taskId === c0.task_id);
    if (hit) cards.set(c, open.filter((x) => x !== hit));
    wx.send(c, renderAck(c0, hit?.code ?? "卡片"), { card: true });
    return ack(frame.headers.req_id);
  };
  client.replyWelcome = async (frame, b) => (isWx(chatOfFrame(frame)) ? ack(frame.headers.req_id) : orig.replyWelcome(frame, b));
  // 媒体走 SendMedia (index.ts 按聊天分流), 不经这两个口; 走到这里说明有人绕过了它。
  client.replyMedia = async (frame, kind, mediaId, video) => {
    const c = chatOfFrame(frame);
    if (!isWx(c)) return orig.replyMedia(frame, kind, mediaId, video);
    log.warn({ chatId: c, kind }, "weixin port: replyMedia bypassed SendMedia — dropped");
    return ack(frame.headers.req_id);
  };
  client.sendMediaMessage = async (chatid, kind, mediaId, video) => {
    if (!isWx(chatid)) return orig.sendMediaMessage(chatid, kind, mediaId, video);
    log.warn({ chatId: chatid, kind }, "weixin port: sendMediaMessage bypassed SendMedia — dropped");
    return ack(reqId(chatid));
  };
  client.hasPendingReplyAck = (frame) => (isWx(chatOfFrame(frame)) ? false : orig.hasPendingReplyAck(frame));
  client.downloadFile = async (url, aesKey) => (url.startsWith("wxcdn:") ? wx.download(url) : orig.downloadFile(url, aesKey));

  return { openCards: (chatId) => live(chatId) };
};
