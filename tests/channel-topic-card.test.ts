// 频道帖 room 的审批卡投递 (2026-11-30 缺陷: 卡发不出去却被当成人拒绝)。
// 目标 key 的 base 是 `topic:<T>/<P>`: targetChatId 必须保留整串 (剥掉 `topic:` 只剩
// `T/P`, >64 字符, 企微回 40058); 传输层按 channel-posts 配对表投到该帖的 native 群,
// 配不上对才退问话人私聊, 两样都没有就显式抛错 —— 绝不静默吞卡。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { targetChatId } from "../daemon/approval.js";
import { installChannelTransport, registerTopic } from "../daemon/channel.js";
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

// ① targetChatId: topic room 整串保留 (去 slot), 不再剥前缀。
assert.equal(targetChatId(`${ROOM}#XavierBrown`), ROOM, "topic room id 保留前缀, 只去 slot");
assert.equal(targetChatId(ROOM), ROOM, "裸 topic room id 原样");
assert.ok(targetChatId(`topic:${T}/${P}`).length > 64, "它本来就超过 64 字符 —— 剥前缀只会更糟");

// ② 传输层: 配对过 = 投该帖 native 群 (持久化在 channel-posts, reload 后仍在)。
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

await client.sendMessage(ROOM, { msgtype: "template_card", template_card: {} });
assert.ok(calls.some((c) => c.via === "send" && c.chatid === OPK), "卡投到该帖 native 群 chatid (裸 opk…)");
assert.ok(!calls.some((c) => c.via === "send" && c.chatid === ROOM), "topic room id 绝不当群 chatid 发出去");
assert.ok(!calls.some((c) => c.via === "cmd"), "卡不进频道");

// ③ 没配对: 没有可投目标 → 显式失败 (approval 侧才会落到 send_card_fail 并留下说明)。
const P2 = "CiCx6uSSu0ExNZkhX1U9HA6u9P/vXJ3LaWHSfs1aa1NaRxAB";
await assert.rejects(
  client.sendMessage(`topic:${T}/${P2}`, { msgtype: "template_card", template_card: {} }),
  /topic_card_no_target/,
  "配不上对又没问话人 → 抛错, 不静默成功",
);

// ④ 存档频道 room (chat:<topic>) 同理: 没有 asker 时不再假装发成功。
registerTopic(T);
await assert.rejects(
  client.sendMessage(T, { msgtype: "template_card", template_card: {} }),
  /topic_card_no_target/,
  "存档频道 room 的卡无问话人 → 抛错",
);

console.log("channel-topic-card: ok");
