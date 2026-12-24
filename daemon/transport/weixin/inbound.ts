// 入站归一化 (纯函数): WxInbound → HumanLine。人 id 沿用 weixin-port 的写法 (帧 from.userid = chatId, 无命名空间),
// 所以 allowFrom / claim 里已有的 `wx_…` 原样可读。
import type { HumanLine, MediaRef, ReplyHandle } from "../../../shared/transport.js";
import type { WxInbound } from "../../weixin.js";
import { addrOf as addrOfRoom, roomOfChat } from "./addr.js";

export const handleOf = (chatId: string): ReplyHandle => ({ transport: "weixin", data: { chatId } });

/** 句柄里取回 chatId; 不是本传输的句柄 / 形状不对 = undefined。 */
export const chatOfHandle = (h: ReplyHandle | undefined): string | undefined => {
  const c = h?.transport === "weixin" ? (h.data as { chatId?: unknown } | undefined)?.chatId : undefined;
  return typeof c === "string" && c ? c : undefined;
};

const refsOf = (m: WxInbound): MediaRef[] => [
  ...m.files.map((f): MediaRef => ({ kind: f.kind, ref: f.ref, name: f.name })),
  ...m.images.map((ref): MediaRef => ({ kind: "image", ref })),
];

/** 一条微信入站 → HumanLine。微信没有群 @, 一对一里每句话都是对 bot 说的 → mentionsBot=true。 */
export const humanLineOf = (m: WxInbound): HumanLine => ({
  transport: "weixin",
  addr: addrOfRoom(roomOfChat(m.chatId))!,
  isDm: false,
  sender: { id: m.chatId },
  msgId: m.msgId,
  at: m.at,
  text: m.text,
  files: refsOf(m),
  ...(m.quote ? { replyTo: { text: m.quote } } : {}),
  mentionsBot: true,
  mentionsOthers: [],
  handle: handleOf(m.chatId),
});

/** 文字、图、文件都没有的入站 (纯表情 / 未识别项) —— 无话可转。 */
export const isEmptyInbound = (m: WxInbound): boolean => !m.text && !m.images.length && !m.files.length;
