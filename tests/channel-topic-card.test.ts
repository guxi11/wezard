// 频道帖 room 的审批卡投递 (2026-11-30 缺陷: 卡发不出去却被当成人拒绝;
// 2026-12-08 缺陷: 投到该帖 native 群 chatid 的卡被企微渲染成帖下一条「[不支持的内容]」)。
// 目标 key 的 base 是 `topic:<T>/<P>`: targetChatId 必须保留整串 (剥掉 `topic:` 只剩
// `T/P`, >64 字符, 企微回 40058); 传输层一律投**问话人私聊** —— 帖子评论区画不出模板卡片
// (native 群 opk… 收下但只贴一条占位), 单聊是 aibot 支持按钮卡片的会话。没有问话人就显式
// 抛错, 绝不静默吞卡。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { targetChatId } from "../daemon/approval.js";
import { installChannelEvents, installChannelTransport, registerTopic } from "../daemon/channel.js";
import { learnChannelPost } from "../daemon/channel-posts.js";

const ROOT = mkdtempSync(join(tmpdir(), "channel-topic-card-"));
const log = pino({ level: "silent" });
const cfgOf = () => ConfigSchema.parse({
  bot: { botId: "test", secret: "test" },
  daemon: { stateDir: join(ROOT, "state") },
  wrc: { allowFrom: ["user:tester"], channel: { history: { enabled: false } } },
  defaultChat: "user:home",
});

const T = "CiDQgsOUFiZKuq72eZjREUPiGDrHhSOAH3aSoMqVm3fklRAB";
const P = "CiBqUR8jyZ+ygBboAR8Yag+laQwkPw7g5ktW2V1OKzoMshAB";
const OPK = "opkSFfCgAAwtKjEZLASkFGrhtZpdbGIQ";
const ROOM = `topic:${T}/${P}`;
const ASKER = "T03880027A";

// ① targetChatId: topic room 整串保留 (去 slot), 不再剥前缀。
assert.equal(targetChatId(`${ROOM}#XavierBrown`), ROOM, "topic room id 保留前缀, 只去 slot");
assert.equal(targetChatId(ROOM), ROOM, "裸 topic room id 原样");
assert.ok(targetChatId(`topic:${T}/${P}`).length > 64, "它本来就超过 64 字符 —— 剥前缀只会更糟");

// ② 传输层: 卡一律投问话人私聊。配对表里的 native 群 (opk…) **不再**是卡片去处 ——
//    投过去企微收下, 但帖下只多一条「[不支持的内容]」, 点不了。
const cfg = cfgOf();
learnChannelPost(cfg, `chat:${OPK}`, T, P);
const calls: Array<{ via: string; chatid?: string; content?: string }> = [];
const client: any = {
  sendMessage: async (chatid: string, body: any) => { calls.push({ via: "send", chatid, content: body?.msgtype }); return {}; },
  reply: async (_h: unknown, _b: unknown, cmd: string) => {
    calls.push({ via: "cmd", content: cmd });
    return { body: {} };
  },
  wsManager: { handleFrame: (_f: unknown) => { /* */ } },
};
installChannelTransport(client, log, cfg);
// 问话人: 一次频道事件就记下 (lastAsker 按频道记, 不依赖配对)。
installChannelEvents(client, cfg, log, { roomFor: () => ROOM });
client.wsManager.handleFrame({
  cmd: "aibot_topic_event_callback",
  body: { topic_id: T, msgid: "m-1", from: { userid: ASKER }, event: { eventtype: "topic_event", topic_event: { type: 1, post_id: "p-1" } } },
});
calls.length = 0;

await client.sendMessage(ROOM, { msgtype: "template_card", template_card: {} });
assert.ok(calls.some((c) => c.via === "send" && c.chatid === ASKER), "卡投问话人私聊 (userid)");
assert.ok(!calls.some((c) => c.via === "send" && c.chatid === OPK), "绝不再投该帖 native 群 —— 帖下会变成「[不支持的内容]」");
assert.ok(!calls.some((c) => c.via === "send" && c.chatid === ROOM), "topic room id 绝不当群 chatid 发出去");
assert.ok(!calls.some((c) => c.via === "cmd" && /aibot_topic_send_(reply|post)/.test(c.content ?? "")), "卡不进频道 (不评论、不发帖)");

// ③ 没见过问话人的频道: 没有可投目标 → 显式失败 (approval 侧落 send_card_fail 并在评论区说明)。
const T2 = "CiDryD4xudvbsVUIaaoCB0cgBqpsLw9zIrF/dummy";
const P2 = "CiCx6uSSu0ExNZkhX1U9HA6u9P/vXJ3LaWHSfs1aa1NaRxAB";
await assert.rejects(
  client.sendMessage(`topic:${T2}/${P2}`, { msgtype: "template_card", template_card: {} }),
  /topic_card_no_target/,
  "没有问话人 → 抛错, 不静默成功",
);

// ④ 存档频道 room (chat:<topic>) 同理: 没有 asker 时不再假装发成功。
registerTopic(T2);
await assert.rejects(
  client.sendMessage(T2, { msgtype: "template_card", template_card: {} }),
  /topic_card_no_target/,
  "存档频道 room 的卡无问话人 → 抛错",
);

console.log("channel-topic-card: ok");
