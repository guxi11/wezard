// 频道的非 @ 帖子 / 评论 (topic_event / topic_reply_event) 里 @ 了别人而非本机器人 → ingest 前丢弃。
// 放行: 开头点 .name、艾特了本机器人 (内置名 + botNames)、只有路径 / 扩展名形状、代码里的 @、topic_at_bot 兜底行。
// 不 fail-open: botNames 没配也拦; 只有 `${inline_mention}` 结构化标记 (正文被剥空) 也拦。
// 帖级闩锁: 本帖出现过明确 @ 别人后, 之后没有明确 @ wezard 的消息都不进 monitor; 明确 @ wezard 才解除。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { installChannelEvents, type ChannelHuman } from "../daemon/channel.js";

// channel.ts 的 seen 去重表是模块级的: id 跨 run 要全局唯一。
let n = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const setup = (botNames: string[]) => {
  const ROOT = mkdtempSync(join(tmpdir(), "channel-mention-"));
  const cfg = ConfigSchema.parse({
    bot: { botId: "test", secret: "test" },
    daemon: { stateDir: join(ROOT, "state") },
    wrc: { allowFrom: ["user:tester"], botNames, channel: { history: { enabled: false } } },
    defaultChat: "user:home",
  });
  const ingested: ChannelHuman[] = [];
  const bodyOf = new Map<string, string>();
  const client = {
    wsManager: { handleFrame: (_f: unknown) => {} },
    reply: async (_h: unknown, body: { post_id_list?: string[]; reply_id_list?: string[] }) => {
      const id = String(body.reply_id_list?.[0] ?? body.post_id_list?.[0]);
      const content = bodyOf.get(id) ?? "";
      return { body: { post_list: [{ post_id: id, content }], reply_list: [{ reply_id: id, post_id: "P", content }] } };
    },
  };
  installChannelEvents(client as never, cfg, pino({ level: "silent" }), { nativeWaitMs: 50, ingest: (e) => ingested.push(e) });
  return { ingested, bodyOf, client: client as never };
};

const frameOf = (kind: "post" | "reply", post: string, id: string) => ({
  cmd: "aibot_topic_event_callback",
  body: {
    topic_id: "topicT", msgid: "m-" + id, from: { userid: "tester" }, create_time: 1700000000,
    event: kind === "post"
      ? { eventtype: "topic_event", topic_event: { type: 1, post_id: post } }
      : { eventtype: "topic_reply_event", topic_reply_event: { type: 1, post_id: post, reply_id: id } },
  },
});

const run = async (botNames: string[], contents: string[], kind: "post" | "reply" = "post"): Promise<ChannelHuman[]> => {
  const { ingested, bodyOf, client } = setup(botNames);
  for (const content of contents) {
    const id = "x" + ++n;
    bodyOf.set(id, content);
    client.wsManager.handleFrame(frameOf(kind, kind === "post" ? id : "P", id));
  }
  await sleep(400);
  return ingested;
};

/** 同一帖内的连续事件 (闩锁按 room 记): 缺省都用本帖的 post id, 也可显式给另一帖验隔离。 */
const runSeq = async (botNames: string[], steps: Array<{ kind: "post" | "reply"; content: string; post?: string }>): Promise<ChannelHuman[]> => {
  const { ingested, bodyOf, client } = setup(botNames);
  const firstPost = "P" + ++n;
  for (const step of steps) {
    const id = "s" + ++n;
    const post = step.post ?? firstPost;
    bodyOf.set(step.kind === "post" ? post : id, step.content);
    client.wsManager.handleFrame(frameOf(step.kind, post, id));
  }
  await sleep(400);
  return ingested;
};

const B = ["weSingapore"];
for (const kind of ["post", "reply"] as const) {
  assert.equal((await run(B, ["@张三 看下", "@张三 @src/foo.ts"], kind)).length, 0, kind + ": 艾特别人 → 不落行");
  assert.equal((await run(B, ["@weSingapore 看下", "@张三 @weSingapore 一起", "@src/foo.ts 看下", "看下", "```java\n@Override\n```", "`@Component` 注解"], kind)).length, 6,
    kind + ": 机器人 / 机器人+别人 / 只有路径 / 无艾特 / 代码块里的 @ → 放行");
  assert.equal((await run([], ["@张三 看下"], kind)).length, 0, kind + ": botNames 未配也拦 (不 fail-open)");
  assert.equal((await run(B, ["请 ${inline_mention:u1} 看下"], kind)).length, 0, kind + ": 只有结构化 @ 标记 → 丢弃");
  assert.equal((await run([], ["请 ${inline_mention:u1} 看下"], kind)).length, 0, kind + ": botNames 未配 + 只有结构化标记 → 丢弃");
  assert.equal((await run([], ["看下"], kind)).length, 1, kind + ": botNames 未配且无 @ → 放行");
  assert.equal((await run([], ["@src/foo.ts 看下", "@wezard 看下"], kind)).length, 2, kind + ": botNames 未配, 只有路径 / 内置机器人名 → 放行");
  // 结构化标记带 id: 点的是本机器人 (cfg.bot.botId) = 目标明确 → 直达 host, 不交给 perceptron。
  const self = await run(B, ["请 ${inline_mention:test} 看下"], kind);
  assert.equal(self.length, 1, kind + ": 结构化 @ 本机器人 → 放行");
  assert.equal(self[0]?.mention, "bot", kind + ": 结构化 @ 本机器人 → mention:bot (直达 host)");
  assert.equal((await run(B, ["请 ${inline_mention:aibOther0001} 看下"], kind)).length, 0, kind + ": 结构化 @ 别的机器人 → 丢弃");
  // 企微选中式 @ 的真实渲染 (2026-12-01 实录 e9efdfe3 / a3236749 / d9b94f63, 三条都进了 monitor):
  // `@名字` + U+200B (常翻倍) + 人给那个机器人打的斜杠命令。名字与 `/log` 黏成一个路径形状
  // token 被资源判据剔掉 → 门以为没叫任何人 → 落行唤醒 monitor。零宽归一后按「艾特别人」丢弃。
  assert.equal((await run(B, ["@项目助手​/log", "@项目助手​/loh", "@项目助手​​/sync template"], kind)).length, 0,
    kind + ": 零宽分隔的艾特别人 + 斜杠命令 → 丢弃 (实录形态)");
  assert.equal((await run(B, ["@weSingapore​/log"], kind)).length, 1, kind + ": 零宽分隔的艾特本机器人 → 放行");
  // 别的 wezard 机器人的回复 (出站收尾 `[✦](…/role?id=…)`) 不是人话 → 不激活任何 wizard。
  assert.equal((await run(B, ["结论 [✦](https://bubble.top/role?id=x&role=chat%3AG%23x)"], kind)).length, 0, kind + ": 其他机器人回复 (wezard link) → 丢弃");
  assert.equal((await run([], ["结论 [✦](https://bubble.top/role?id=x&role=chat%3AG%23x)"], kind)).length, 0, kind + ": 其他机器人回复 → 丢弃 (botNames 未配也拦)");
}

// ── 帖级闩锁 ────────────────────────────────────────────────────────────
// 2026-12-04 实录: 首条帖文 `@项目助手 当前频道的创建人是谁` 只 @ 了别的机器人, 后续消息也不该被感知。
// 首条帖文 (结构化 @ 别人) → 闩上; 闩锁期内无 @ 的消息丢弃; 明确 @ wezard 解除, 之后恢复。
assert.equal((await runSeq(B, [
  { kind: "post", content: "@张三 首帖" },
  { kind: "reply", content: "看下" },
  { kind: "reply", content: "再补一句" },
])).length, 0, "首条帖文 @ 别人 → 闩锁; 期内无 @ 的评论 → 丢弃");

assert.equal((await runSeq(B, [
  { kind: "post", content: "请 ${inline_mention:aibOther0001} 看下" },
  { kind: "reply", content: "看下" },
  { kind: "reply", content: "还有这个" },
])).length, 0, "首条帖文结构化 @ 别人 → 闩锁; 期内无 @ 的评论 → 丢弃");

assert.equal((await runSeq(B, [
  { kind: "post", content: "@张三 首帖" },
  { kind: "reply", content: "看下" },
  { kind: "reply", content: "@wezard 处理下" },
  { kind: "reply", content: "补充" },
])).length, 2, "明确 @ wezard → 解除闩锁, 之后普通消息放行");

assert.equal((await runSeq(B, [
  { kind: "post", content: "请 ${inline_mention:aibOther0001} 看下" },
  { kind: "reply", content: "@weSingapore 处理下" },
  { kind: "reply", content: "补充" },
])).length, 2, "结构化 @ 别人后, @ 配置的机器人名同样解除");

assert.equal((await runSeq(B, [
  { kind: "post", content: "@张三 首帖" },
  { kind: "reply", content: "@all 都看下" },
  { kind: "reply", content: "补充" },
])).length, 2, "@全员 = 明确点本机器人 → 解除");

// .name 寻址闩锁期内照常放行, 但不算「明确 @ wezard」: 不解除, 后面的普通消息仍丢。
assert.equal((await runSeq(B, [
  { kind: "post", content: "@张三 首帖" },
  { kind: "reply", content: ".wezardd-53 看下" },
  { kind: "reply", content: "普通消息" },
])).length, 1, ".name 放行但不解除闩锁");

// 闩锁按 room 记: 另一帖 (另一个 post id) 不受影响。
assert.equal((await runSeq(B, [
  { kind: "post", content: "@张三 首帖" },
  { kind: "post", content: "看下", post: "P-other" },
])).length, 1, "另一帖的普通消息不受本帖闩锁影响");

// 同时 @ 别人与本机器人 → 明确点了我: 放行 (且不闩锁)。
assert.equal((await runSeq(B, [
  { kind: "post", content: "@张三 @weSingapore 一起看下" },
  { kind: "reply", content: "看下" },
])).length, 2, "@别人 + @本机器人 → 放行, 不闩锁");

console.log("channel mention filter ok");
