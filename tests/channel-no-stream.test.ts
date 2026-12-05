// 频道场景完全不做 stream (人 2026-12-05 口径, 帖 77f552a5.23): 频道帖的 stream 落在帖子原生的
// aibot 会话里 —— 帖评论区看不到, 未收口就是一条永不消失的「…」气泡。传输层把来自频道帖的
// replyStream 一律改判: 中间帧丢弃, finish 的正文评论回根帖; 群 / 微信 / 私聊照旧走原生 stream。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { installChannelTransport, rawReplyStream } from "../daemon/channel.js";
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
  wsManager: { handleFrame: (_f: unknown) => { /* */ } },
};
installChannelTransport(client, log, cfg);

const channelFrame = { headers: {}, body: { chatid: OPK, compat_info: { source: "channel" } } };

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

console.log("channel-no-stream: ok");
