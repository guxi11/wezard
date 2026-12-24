// SendMedia 的企微 aibot 实现: 上传临时素材 → 主动推送 (aibot_send_msg)。
// 不走被动 replyMedia: 它要绑一条入站帧的 req_id, 而 wizard 发文件的时刻多半不在
// 人开的那一轮里 (私聊轮、回执轮、定时任务); 主动推送对任何已互动过的会话都成立。
import { readFileSync } from "node:fs";
import type { WSClient } from "@wecom/aibot-node-sdk";
import type { Logger } from "pino";
import { baseOfKey } from "../shared/session-label.js";
import { errText } from "./last-response.js";
import { inboxName, planMedia, saveToInbox, sniffExt, type MediaKind, type MediaSpec, type SendMedia } from "./media.js";

// SDK 1.0.7 把每个回执的等待写死 5s (aibot-node-sdk #27), 大文件分片的回执常 6–8s 才到,
// 被误判失败、重传又被服务端拒。上传期间放宽, 最后一个上传结束时还原 —— 期间别的发送
// 也跟着宽限, 只是失败报得晚些, 无害。
const UPLOAD_ACK_MS = 30_000;
type AckKnob = { replyAckTimeout: number };
const widenAck = (client: WSClient): (() => void) => {
  const mgr = (client as unknown as { wsManager?: AckKnob }).wsManager;
  if (!mgr || typeof mgr.replyAckTimeout !== "number") return () => {};
  const st = ackState.get(mgr) ?? { n: 0, orig: mgr.replyAckTimeout };
  ackState.set(mgr, { ...st, n: st.n + 1 });
  mgr.replyAckTimeout = Math.max(st.orig, UPLOAD_ACK_MS);
  return () => {
    const cur = ackState.get(mgr)!;
    if (cur.n > 1) { ackState.set(mgr, { ...cur, n: cur.n - 1 }); return; }
    ackState.delete(mgr);
    mgr.replyAckTimeout = cur.orig;
  };
};
const ackState = new WeakMap<AckKnob, { n: number; orig: number }>();

/** `chat:wr…#slot` → `wr…`: SDK 只认裸 chatid / userid。 */
export const chatIdOf = (target: string): string => baseOfKey(target).replace(/^(user|chat|group):/, "");

/** 上传一份本地媒体, 换 media_id —— 频道帖子 / 评论的 image_list · inline_file_list 要它
 *  (那条路不能走 sendMediaMessage: 频道没有群 chatid)。校验与 sendMedia 共用 planMedia。 */
export const uploadMediaId = async (
  client: WSClient, target: string, spec: MediaSpec, log: Logger,
): Promise<{ ok: true; kind: MediaKind; name: string; bytes: number; mediaId: string } | { ok: false; reason: string }> => {
  const plan = planMedia(spec);
  if (!plan.ok) return plan;
  const chatId = chatIdOf(target);
  if (!chatId) return { ok: false, reason: `认不出收件聊天: ${target}` };
  if (!client.isConnected) return { ok: false, reason: "企微长连接没连上, 稍后再试" };
  const { kind, name, bytes } = plan;
  const restore = widenAck(client);
  try {
    const mediaId = (await client.uploadMedia(readFileSync(spec.path), { type: kind, filename: name })).media_id;
    log.info({ chatId, kind, name, bytes }, "tx media (upload)");
    return { ok: true, kind, name, bytes, mediaId };
  } catch (e) {
    log.warn({ chatId, kind, name, bytes, err: errText(e) }, "tx media upload failed");
    return { ok: false, reason: `企微拒收上传 (${name}): ${errText(e)}` };
  } finally {
    restore();
  }
};

export const aibotSendMedia = (face: WSClient, log: Logger): SendMedia => async (target, spec) => {
  const up = await uploadMediaId(face, target, spec, log);
  if (!up.ok) return up;
  const chatId = chatIdOf(target);
  const video = up.kind === "video" ? { title: spec.title, description: spec.description } : undefined;
  try {
    await face.sendMediaMessage(chatId, up.kind, up.mediaId, video);
    log.info({ chatId, kind: up.kind, name: up.name, bytes: up.bytes }, "tx media");
    return { ok: true, kind: up.kind, name: up.name, bytes: up.bytes };
  } catch (e) {
    log.warn({ chatId, kind: up.kind, name: up.name, bytes: up.bytes, err: errText(e) }, "tx media failed");
    return { ok: false, reason: `企微拒收 (${up.kind} ${up.name}): ${errText(e)}` };
  }
};

/** 下载并解密一份入站企微媒体到 inbox (图片 / 文件 / 视频): 落盘名留原文件名 (没有就按魔数补扩展名), 瞬时失败重试一次。
 *  与 inbound.ts 的 downloadToInbox 同一份行为 (那份是模块私有的, 本节点不动 inbound), 给 Transport.download 用。 */
export const downloadAibotMedia = async (
  client: Pick<WSClient, "downloadFile">, log: Logger, inboxDir: string,
  a: { url: string; aesKey?: string; msgid: string; index: number },
  attempt = 0,
): Promise<{ ok: true; path: string; bytes: number } | { ok: false; reason: string }> => {
  try {
    const { buffer, filename } = await client.downloadFile(a.url, a.aesKey);
    const saved = saveToInbox(inboxDir, inboxName(a.msgid, a.index, filename || `media${sniffExt(buffer)}`), buffer);
    if ("reason" in saved) { log.warn({ bytes: buffer.length, reason: saved.reason }, "media not saved"); return { ok: false, reason: saved.reason }; }
    log.info({ url: a.url.slice(0, 80), bytes: buffer.length, abs: saved.path }, "media saved");
    return { ok: true, path: saved.path, bytes: buffer.length };
  } catch (e) {
    log.error({ err: errText(e), attempt }, "media download failed");
    return attempt < 1 ? downloadAibotMedia(client, log, inboxDir, a, attempt + 1) : { ok: false, reason: errText(e) };
  }
};
