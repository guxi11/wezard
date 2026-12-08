// 频道场景完全不做 stream (人 2026-12-05 口径, 帖 77f552a5.23): 频道帖的 stream 落在帖子原生的
// aibot 会话里 —— 帖评论区看不到, 未收口就是一条永不消失的「…」气泡。传输层把来自频道帖的
// replyStream 一律改判: 中间帧丢弃, finish 的正文评论回根帖; 群 / 微信 / 私聊照旧走原生 stream。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { installChannelEvents, installChannelTransport, rawReplyStream } from "../daemon/channel.js";
import { learnChannelPost } from "../daemon/channel-posts.js";

const ROOT = mkdtempSync(join(tmpdir(), "channel-no-stream-"));
const log = pino({ level: "silent" });
const cfg = ConfigSchema.parse({
  bot: { botId: "test", secret: "test" },
  daemon: { stateDir: join(ROOT, "state") },
  wrc: { allowFrom: ["user:tester"], channel: { history: { enabled: false } } },
  defaultChat: "user:home",
});
const T = "CiDQgsOUFiZKuq72eZjREUPiGDrHhSOAH3aSoMqVm3fklRAB";
const P = "CiBqUR8jyZ+ygBboAR8Yag+laQwkPw7g5ktW2V1OKzoMshAB";
const OPK = "opkSFfCgAAwtKjEZLASkFGrhtZpdbGIQ";
learnChannelPost(cfg, `chat:${OPK}`, T, P);

const calls: Array<{ via: string; data: unknown }> = [];
const client: any = {
  sendMessage: async (chatid: string, body: any) => { calls.push({ via: "send", data: { chatid, body } }); return {}; },
  reply: async (_h: unknown, body: unknown, cmd: string) => { calls.push({ via: "cmd", data: { cmd, body } }); return { body: {} }; },
  replyStream: async (frame: unknown, id: string, content: string, finish?: boolean) => {
    calls.push({ via: "stream", data: { frame, id, content, finish } });
    return {};
  },
  replyStreamWithCard: async (frame: unknown, id: string, content: string, finish?: boolean, options?: any) => {
    calls.push({ via: "stream-card", data: { frame, id, content, finish, options } });
    return {};
  },
  wsManager: { handleFrame: (_f: unknown) => { /* */ } },
};
installChannelTransport(client, log, cfg);

const channelFrame = { headers: {}, body: { chatid: OPK, compat_info: { source: "channel" } } };

// ⑧ 用: 一个频道事件就记下问话人 (卡片投它私聊, 见 ⑧)。
const ASKER = "T03880027A";
installChannelEvents(client, cfg, log, { roomFor: () => `topic:${T}/${P}` });
client.wsManager.handleFrame({
  cmd: "aibot_topic_event_callback",
  body: { topic_id: T, msgid: "m-seed", from: { userid: ASKER }, event: { eventtype: "topic_event", topic_event: { type: 1, post_id: "p-seed" } } },
});
await new Promise((r) => setTimeout(r, 20));
calls.length = 0;

// ① 频道帖的 ack / 进度帧: 直接丢弃, 不进行任何传输。
calls.length = 0;
await client.replyStream(channelFrame, "s1", "…", false);
assert.equal(calls.length, 0, "频道帖的中间帧不出站");

// ② finish 的正文: 评论回根帖 (不走原生 stream)。
calls.length = 0;
await client.replyStream(channelFrame, "s1", "答案正文", true);
assert.ok(!calls.some((c) => c.via === "stream"), "频道帖的收口正文不走 stream");
const reply = calls.find((c) => c.via === "cmd" && (c.data as any).cmd === "aibot_topic_send_reply") as any;
assert.ok(reply, "收口正文以 send_reply 评论回根帖");
assert.equal(reply.data.body.topic_id, T);
assert.equal(reply.data.body.post_id, P);
assert.ok(String(reply.data.body.content).includes("答案正文"));

// ③ 空收口 (无正文): 丢弃, 不发空气泡 / 空评论。
calls.length = 0;
await client.replyStream(channelFrame, "s1", "", true);
assert.equal(calls.filter((c) => c.via === "cmd").length, 0, "空收口什么都不发");

// ④ 群 / 私聊帧: 原样走 stream (行为不变)。
calls.length = 0;
const groupFrame = { headers: {}, body: { chatid: "wrGroup" } };
await client.replyStream(groupFrame, "s2", "群里的流式正文", true);
assert.equal(calls.filter((c) => c.via === "stream").length, 1, "普通群的 stream 行为不变");

// ⑤ 原始通道: 已经开出去的残留流要靠它收口 (boot sweep), 拦截层会把 finish 改判成评论。
calls.length = 0;
const raw = rawReplyStream(client);
assert.equal(typeof raw, "function", "installChannelTransport 留了原始 replyStream");
await raw!(channelFrame, "s3", " ", true);
assert.equal(calls.filter((c) => c.via === "stream").length, 1, "原始通道直达原生 stream (收残留流用)");

// ⑥ 判据是目标不是来源: mirror 的 turn 关联 stream 帧不带 compat_info.source=channel,
//    chatid 是该帖的原生群 (配对表认识) —— 同样中间帧丢弃、收口正文评论回根帖。
const mirrorFrame = { headers: {}, body: { chatid: OPK } };
calls.length = 0;
await client.replyStream(mirrorFrame, "s4", "…", false);
assert.equal(calls.length, 0, "无 compat_info 的频道帖中间帧也不出站");
calls.length = 0;
await client.replyStream(mirrorFrame, "s4", "mirror 收口正文", true);
assert.ok(!calls.some((c) => c.via === "stream"), "无 compat_info 的频道帖收口不走 stream");
const mirrorReply = calls.find((c) => c.via === "cmd" && (c.data as any).cmd === "aibot_topic_send_reply") as any;
assert.ok(mirrorReply, "无 compat_info 的频道帖收口以 send_reply 评论回根帖");
assert.equal(mirrorReply.data.body.topic_id, T);
assert.equal(mirrorReply.data.body.post_id, P);

// ⑦ 无 compat_info 的普通群帧仍原样走 stream (目标不在频道就是普通群)。
calls.length = 0;
await client.replyStream({ headers: {}, body: { chatid: "wrOtherGroup" } }, "s5", "群里正文", true);
assert.equal(calls.filter((c) => c.via === "stream").length, 1, "普通群的 stream 行为不变");

// ⑧ replyStreamWithCard: 频道帖的收口正文评论回根帖, 详情卡投**问话人私聊**
//    (帖子 native 群收下卡片只会在帖下贴一条「[不支持的内容]」, 按钮点不了), 不落原生 stream。
calls.length = 0;
const card = { card_type: "button_interaction", main_title: { title: "本轮工具调用" }, task_id: "t1", button_list: [] };
await client.replyStreamWithCard(mirrorFrame, "s6", "带卡收口正文", true, { templateCard: card });
assert.equal(calls.filter((c) => c.via === "stream-card").length, 0, "频道帖带卡收口不落原生 stream");
assert.ok(calls.some((c) => c.via === "cmd" && (c.data as any).cmd === "aibot_topic_send_reply"), "正文评论回根帖");
const cardSend = calls.find((c) => c.via === "send") as any;
assert.ok(cardSend, "详情卡投问话人私聊");
assert.equal(cardSend.data.chatid, ASKER);
assert.equal(cardSend.data.body.msgtype, "template_card");

console.log("channel-no-stream: ok");
