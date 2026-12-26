// P2-cut-room 返工: ① 帖子的文件只发一次 (fileRouteOf) ② 超长正文在中间件按页拆, 每页各带作者头 + footer (别的 corps 机器人认「以 footer 收尾」丢机器人气泡)
//   ③ 企微适配器对空文本不发空 markdown / 空评论 (素材照发)
// 运行: npx tsx tests/cut-room-chunks.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { bindTagLinker } from "../shared/session-label.js";
import { endsWithBotFooter } from "../shared/message-footer.js";
import { chatOutboundMiddleware, fileRouteOf, paginate, type OutboundPlan } from "../daemon/outbound.js";
import { footerTarget, responseFormatPolicy, withBubbleFooter } from "../daemon/message-format.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { createWecomTransport } from "../daemon/transport/wecom/index.js";
import { FakeWecomClient } from "./support/fake-wecom-client.js";

const log = pino({ level: "silent" });
const cfg = ConfigSchema.parse({ bot: { botId: "aibTEST", secret: "s" }, daemon: { stateDir: join(mkdtempSync(join(tmpdir(), "cut-room-chunks-")), "state") }, chats: { corps: "user:admin" } });
const worker = "user:admin#worker";
const urlOf = (t: string) => `https://own.test/base/role?id=ticket&role=${encodeURIComponent(t)}`;
bindTagLinker({
  urlOf, nameOf: () => "worker", resolve: (n) => (n === "worker" ? worker : undefined),
  targetOfUrl: (u) => footerTarget(u, "https://own.test/base/", () => worker, (t) => t === worker),
  known: (n) => n === "worker",
});
const head = `[.worker](${urlOf(worker)}): `;
const policy = (chatid: string) => responseFormatPolicy(cfg, { chatid }, urlOf);

// ── ① 文件只走一条路 ──
{
  const plan = (p: OutboundPlan): string => fileRouteOf(p);
  assert.equal(plan({ via: "post", channel: "T1", post: "P1" }), "with-text", "帖子的文件随 registry.send 走, 不得再 sendMedia 一遍");
  assert.equal(plan({ via: "channel", topicId: "T1", action: "post" }), "topic-media");
  assert.equal(plan({ via: "group", chatId: "wrG" }), "send-media");
  assert.equal(plan({ via: "wx", chatId: "wx_o9" }), "send-media");
}

// ── ② 分页 ──
const MAX = 3800;
const line = (i: number) => `第 ${String(i).padStart(3, "0")} 行: ${"内容".repeat(20)}`;
const body = Array.from({ length: 120 }, (_, i) => line(i)).join("\n\n");
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const checkPages = (pages: string[], label: string): void => {
  assert.ok(pages.length > 2, `${label}: 拆成多页 (${pages.length})`);
  pages.forEach((p, i) => {
    assert.ok(endsWithBotFooter(p), `${label}: 第 ${i + 1} 页以 footer 收尾`);
    assert.match(p, /^worker： /, `${label}: 第 ${i + 1} 页自带作者头`);
    assert.ok(p.includes(`${i + 1}/${pages.length}`), `${label}: 第 ${i + 1} 页带页码`);
    assert.ok(bytes(p) <= MAX, `${label}: 第 ${i + 1} 页 ${bytes(p)}B 不超上限`);
  });
  const text = pages.join("\n");
  for (let i = 0; i < 120; i++) assert.ok(text.includes(line(i)), `${label}: 第 ${i} 行没丢`);
};
{
  // 纯函数: 群 footer
  const footer = (raw: string) => withBubbleFooter(raw, "chat:wrG");
  checkPages(paginate(head + body, MAX, footer), "paginate");
  const short = paginate(head + "短话", MAX, footer);
  assert.equal(short.length, 1);
  assert.equal(short[0], footer(head + "短话"), "放得下的消息与不分页同形");
  assert.deepEqual(paginate("[corps] 无头系统行", MAX, footer), ["[corps] 无头系统行"], "无头正文不挂 footer 也不加页码");
}
{
  // 经 registry + 企微适配器: 每个真发出去的气泡 (群 markdown / 帖子评论) 都带头带尾
  const client = new FakeWecomClient();
  client.replyBody = () => ({});
  const reg = createTransportRegistry();
  reg.register(createWecomTransport({ client: client.asClient(), cfg, log, channels: () => ["T1"] }));
  reg.use(chatOutboundMiddleware({ policy, up: () => true, log, maxBytes: () => MAX }));

  const g = await reg.send("chat:wrG", { md: head + body });
  assert.equal(g.ok, true);
  checkPages(client.sent.map((s) => s.body.markdown.content as string), "群");

  const t = await reg.send("topic:T1/P1", { md: head + body });
  assert.equal(t.ok, true);
  const comments = client.replies.filter((r) => r.cmd === "aibot_topic_send_reply").map((r) => String(r.body.content ?? r.body.text?.content ?? ""));
  checkPages(comments, "帖子");

  // 第一页失败就停, 不发残篇
  client.sent.length = 0;
  client.failNext.push(new Error("boom"));
  const f = await reg.send("chat:wrG", { md: head + body });
  assert.equal(f.ok, false);
  assert.equal(client.sent.length, 0);
}
{
  // 文件只跟第一页
  const mw = chatOutboundMiddleware({ policy, up: () => true, maxBytes: () => MAX });
  const ctx = { room: "chat:wrG", addr: { kind: "group" as const, chat: "wrG" }, transport: "wecom" as const, what: "text" as const };
  const file = { path: "/x/a.png", kind: "image" as const, name: "a.png" };
  const v = await mw.before!(ctx, { md: head + body, files: [file] });
  assert.ok(Array.isArray(v) && v.length > 2);
  const pages = v as Array<{ files?: unknown[] }>;
  assert.equal(pages[0]!.files?.length, 1);
  assert.ok(pages.slice(1).every((p) => (p.files?.length ?? 0) === 0), "续页不带文件");
}

// ── ③ 空文本不发空 markdown / 空评论 ──
{
  const client = new FakeWecomClient();
  client.replyBody = () => ({});
  const t = createWecomTransport({ client: client.asClient(), cfg, log, channels: () => ["T1"] });
  const file = { path: "/nonexistent/a.png", kind: "image" as const, name: "a.png" };
  await t.send({ kind: "group", chat: "wrG" }, { md: "", files: [file] });
  assert.equal(client.sent.some((s) => s.body.msgtype === "markdown"), false, "群: 空文本不发 markdown (它被拒会抛在文件之前)");
  await t.send({ kind: "group", chat: "wrG" }, { md: "  \n " });
  assert.equal(client.sent.length, 0, "群: 全空白什么都不发");
  client.replies.length = 0;
  const r = await t.send({ kind: "thread", container: "T1", root: "P1" }, { md: "" });
  assert.equal(r.ok, true);
  assert.equal(client.replies.length, 0, "帖子: 空文本又无素材不发空评论");
}

console.log("cut-room chunks ok");
