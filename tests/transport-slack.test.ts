// Slack 适配器 (daemon/transport/slack/): 全部用假 client, 不联网。
//   1. 契约: runTransportContract 跑真适配器 (假 SlackApi)
//   2. mrkdwn: 中立 md → mrkdwn / mrkdwn → 纯文本 / 分块
//   3. Block Kit: 对照表里每种卡型 → blocks, 并核对 Slack 文档的长度 / 数量上限
//   4. 点击: block_actions → CardAction (按钮 / 菜单 / 选择卡提交 / 选项变动 / 哨兵互斥)
//   5. 入站: 事件样例 (照官方文档 JSON) → HumanLine, 去重 / 过滤 / 话题 / 文件 / 提及
//   6. 传输行为: ack 在前、话题 / 引用 / DM / 上传 / 占位 / 改卡 / 下载安全
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { createSlackTransport, SLACK_CAPS } from "../daemon/transport/slack/index.js";
import { addrOfRoom, roomOfAddr } from "../daemon/transport/slack/addr.js";
import { clickOf, parseBlockId, renderBlocks, type SlackBlock } from "../daemon/transport/slack/blocks.js";
import { dedupKey, humanLineOf } from "../daemon/transport/slack/inbound.js";
import { chunkText, fromMrkdwn, mentionIds, toMrkdwn } from "../daemon/transport/slack/mrkdwn.js";
import { isSlackFileUrl } from "../daemon/transport/slack/api.js";
import type { Card, CardAction, HumanLine, Transport } from "../shared/transport.js";
import { capsProblems } from "../shared/transport.js";
import { kindOf, transportOfRoomId } from "../shared/room-kind.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { runTransportContract, type ContractRig } from "./support/transport-contract.js";
import { ALICE, BOT, createFakeSlack, type FakeSlack } from "./support/fake-slack-api.js";

const log = pino({ level: "silent" });
const cfg = { botToken: "xoxb-test", appToken: "xapp-test", botName: "", };
const tmp = mkdtempSync(join(tmpdir(), "slack-test-"));
const ok = (what: string): void => console.log(`  ✓ [slack] ${what}`);
const cfgOf = (over: Partial<typeof cfg> = {}) => ({ ...cfg, ...over });

const GROUP = "slack:chat:C0123ABCD";
const DIRECT = `slack:user:${ALICE}`;
const THREAD = "slack:thread:C0123ABCD/1700000000.000100";

const blocksOf = (c: Card, rev?: string): SlackBlock[] => renderBlocks(c, rev).blocks;
const find = (bs: SlackBlock[], type: string): SlackBlock[] => bs.filter((b) => b.type === type);
const textOf = (bs: SlackBlock[]): string => JSON.stringify(bs);

// 官方文档里的事件样例 (docs.slack.dev/reference/events/message, app_mention) 的形状
const msgEvent = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "message", channel: "C0123ABCD", user: ALICE, text: "Hello world", ts: "1355517523.000005", channel_type: "channel", ...over,
});

// ── 1. 契约 ──────────────────────────────────────────────────────────
const makeRig = (): ContractRig & { fake: FakeSlack } => {
  const fake = createFakeSlack();
  const transport = createSlackTransport({ cfg: cfgOf(), log, client: fake.api, inboxDir: join(tmp, "inbox") });
  return {
    fake, transport,
    rooms: { group: GROUP, direct: DIRECT, thread: THREAD },
    foreign: ["dm:w000000000001|w000000000002", "adhoc:abcdef01", "feishu:chat:oc_1", "chat:wrABC", "user:alice"],
    badRef: { kind: "file", ref: "https://evil.example.com/steal", name: "x.txt" },
    emitMessage: async (over = {}) => { fake.emitEvent("message", msgEvent({ text: over.text ?? "你好 @bot" })); },
    emitClick: async (card, key, ids) => { fake.emitInteractive(fake.clickPayload(card, key, ids?.map((i) => `o:${i}`))); },
    outboxView: () => fake.posts.map((p) => (p.blocks ? { kind: "card" as const, text: p.text } : { kind: "text" as const, text: p.text })),
    breakSend: () => fake.failNextPost("ratelimited", true),
    cleanup: async () => undefined,
  };
};
await runTransportContract("slack", makeRig);

// ── 2. caps / 寻址 ───────────────────────────────────────────────────
assert.deepEqual(capsProblems(SLACK_CAPS), []);
assert.equal(SLACK_CAPS.markdown, "mrkdwn");
assert.equal(SLACK_CAPS.cards, "native");
assert.equal(SLACK_CAPS.cardUpdateWindowMs, null, "chat.update 对机器人消息没有文档化时限");
assert.equal(SLACK_CAPS.history, false);
for (const [room, kind] of [[GROUP, "group"], [DIRECT, "direct"], [THREAD, "thread"]] as const) {
  assert.equal(kindOf(room), kind);
  assert.equal(transportOfRoomId(room), "slack");
  assert.equal(roomOfAddr(addrOfRoom(room)!), room);
}
for (const bad of ["slack:chat:", "slack:chat:lower", "slack:user:C0123ABCD", "slack:thread:C0123ABCD", "slack:thread:C0123ABCD/notts", "slack:thread:C0123ABCD/1700000000.000100/x", "slack:other:C1"]) {
  assert.equal(addrOfRoom(bad), undefined, `畸形 room id: ${bad}`);
}
ok("caps 取值 / room id 编码互逆且与 room-kind 一致");

// ── 3. mrkdwn ────────────────────────────────────────────────────────
assert.equal(toMrkdwn("**bold** and *it* and ~~gone~~ and `a<b`"), "*bold* and _it_ and ~gone~ and `a&lt;b`");
assert.equal(toMrkdwn("# 标题\n正文"), "*标题*\n正文");
assert.equal(toMrkdwn("- a\n- b\n  * c"), "• a\n• b\n  • c");
assert.equal(toMrkdwn("[文档](https://docs.slack.dev/?a=1&b=2)"), "<https://docs.slack.dev/?a=1&amp;b=2|文档>");
assert.equal(toMrkdwn("a & b < c > d"), "a &amp; b &lt; c &gt; d", "& < > 必须转义");
assert.equal(toMrkdwn("<!channel> <@U123>"), "&lt;!channel&gt; &lt;@U123&gt;", "模型输出里的特殊提及不能真的 @ 到人");
assert.equal(toMrkdwn("> 引用\n正文"), "> 引用\n正文");
assert.equal(toMrkdwn("```ts\nconst a = 1 < 2;\n```"), "```\nconst a = 1 &lt; 2;\n```", "围栏去语言标记, 内容转义, 不被格式规则碰");
assert.equal(toMrkdwn("```\n**not bold**\n```"), "```\n**not bold**\n```");
assert.ok(toMrkdwn("| a | b |\n|---|---|\n| 1 | 2 |").startsWith("```\n| a | b |"), "表格进代码块");
assert.equal(toMrkdwn("snake_case_name 2*3*4"), "snake_case_name 2*3*4", "不误伤下划线 / 乘号");
assert.equal(toMrkdwn("xy"), "xy", "私有区字符不能冒充占位符");
assert.equal(toMrkdwn("1. one\n2. two"), "1. one\n2. two");
ok("md → mrkdwn");

assert.equal(fromMrkdwn("<@U0LAN0Z89> is it everything a river should be?", { botUserId: "U0LAN0Z89" }), "is it everything a river should be?");
assert.equal(fromMrkdwn("Hey <@U012AB3CD>, <@U012AB3CE|bob>"), "Hey @U012AB3CD, @bob");
assert.equal(fromMrkdwn("see <#C0838UC2D|general> <https://x.io|X site> <https://y.io> <mailto:a@b.c|a@b.c>"), "see #general X site (https://x.io) https://y.io a@b.c");
assert.equal(fromMrkdwn("<!here> <!subteam^S123|@devs> <!date^1392734382^{date}|Feb 18>"), "@here @devs Feb 18");
assert.equal(fromMrkdwn("a &lt; b &amp;&amp; c &gt; d"), "a < b && c > d");
assert.deepEqual(mentionIds("<@U1AAA> <@W2BBB|x> <@U1AAA> <!here>"), ["U1AAA", "W2BBB"]);
ok("mrkdwn → 文本 / 提及抽取");

const lim = { maxBytes: 200, maxChars: 80 };
assert.deepEqual(chunkText("short", lim), ["short"]);
assert.deepEqual(chunkText("", lim), []);
const big = Array.from({ length: 30 }, (_, i) => `line ${i} ${"x".repeat(10)}`).join("\n");
const parts = chunkText(big, lim);
assert.ok(parts.length > 3 && parts.every((p) => p.length <= 80 && Buffer.byteLength(p) <= 200), "每块都不超限");
assert.equal(parts.join("\n"), big, "按行断开, 拼回原文");
const cjk = chunkText("长".repeat(300), { maxBytes: 90, maxChars: 4000 });
assert.ok(cjk.every((p) => Buffer.byteLength(p) <= 90) && cjk.join("") === "长".repeat(300), "按字节限切 CJK 不劈码点");
const emoji = chunkText("😀".repeat(100), { maxBytes: 4000, maxChars: 21 });
assert.ok(emoji.every((p) => p.length <= 21) && emoji.join("") === "😀".repeat(100), "按 UTF-16 单元切 emoji 不劈代理对");
const fenced = chunkText("```\n" + Array.from({ length: 20 }, (_, i) => `code line ${i}`).join("\n") + "\n```", lim);
assert.ok(fenced.length > 1);
assert.ok(fenced.every((p) => (p.split("```").length - 1) % 2 === 0), "断在围栏里的块补 ``` 收口 / 重开: 每块围栏成对");
assert.ok(fenced.every((p) => p.length <= 80 && Buffer.byteLength(p) <= 200));
ok("分块: 行边界 / 字节 / 字符 / 围栏");

// ── 4. Block Kit 渲染: 对照表里的每种卡 ──────────────────────────────
const approval: Card = {
  id: "t-approval", from: { label: "🧙 .fix", tone: "alert" }, title: "🔐 Bash 请求放行", quote: { text: "rm -rf /tmp/x ```evil```", url: "https://view.example/detail?id=1" },
  facts: [{ label: "危险", value: "删除文件" }, { label: "审核", value: "未通过" }],
  menu: { label: "更多", items: [{ key: "expand|t-approval", label: "📄 展开完整命令" }] },
  links: [{ label: "🔍 完整命令", url: "https://view.example/detail?id=1&x=<y>" }],
  buttons: [
    { key: "t-approval|deny", label: "❌ 拒绝", tone: "danger" },
    { key: "t-approval|window", label: "⏱ 10 分钟", tone: "default" },
    { key: "t-approval|allow", label: "✅ 放行", tone: "primary" },
  ],
};
{
  const m = renderBlocks(approval);
  const bs = m.blocks;
  assert.equal(bs[0]!.type, "context");
  assert.ok(textOf([bs[0]!]).includes("🚨"), "alert 卡的身份位带警示");
  const head = bs[1]!;
  assert.equal(head.type, "section");
  assert.equal((head.accessory as { type: string }).type, "overflow", "action_menu → overflow「⋯」");
  const acts = find(bs, "actions")[0]!;
  const els = acts.elements as Array<{ type: string; style?: string; value: string; text: { text: string } }>;
  assert.deepEqual(els.map((e) => e.style), ["danger", undefined, "primary"], "tone → style (default 不带 style)");
  assert.deepEqual(els.map((e) => e.value), approval.buttons!.map((b) => b.key), "按钮 value = 点击键");
  assert.ok(els.every((e) => e.text.text.length <= 75));
  const quote = bs.find((b) => b.type === "section" && String((b.text as { text: string }).text).includes("rm -rf"))!;
  assert.ok(!(quote.text as { text: string }).text.slice(3, -3).includes("```"), "引用体里的 ``` 被拆开, 不会提前闭合代码块");
  assert.ok(textOf(bs).includes("&lt;y&gt;"), "链接 url 转义 < >");
  assert.equal(find(bs, "section").find((b) => b.fields)!.fields!.constructor, Array);
  assert.ok(m.text.includes("Bash 请求放行") && !m.text.includes("*"), "text 兜底: 通知用的纯文本");
  assert.deepEqual(parseBlockId(acts.block_id), { card: "t-approval", role: "btn" });
  assert.notEqual(blocksOf(approval, "abc").find((b) => b.type === "actions")!.block_id, acts.block_id, "改卡换新 block_id");
  assert.deepEqual(parseBlockId(blocksOf(approval, "abc").find((b) => b.type === "actions")!.block_id), { card: "t-approval", role: "btn" }, "带版本后缀照样解析");
}
{ // 已决回执: inert 不画按钮, 画状态行; allow_window 终态 (cancel_window:*) 非 inert 仍是按钮
  const resolved: Card = { ...approval, menu: undefined, buttons: [{ key: "noop:t-approval", label: "✅ 已放行", inert: true }] };
  const bs = blocksOf(resolved);
  assert.equal(find(bs, "actions").length, 0, "终态卡没有可点元素");
  assert.ok(textOf(bs).includes("→ ✅ 已放行"));
  const win: Card = { ...resolved, buttons: [{ key: "cancel_window:chat:wr1", label: "⏱ 取消自动通过", tone: "default" }] };
  assert.equal(find(blocksOf(win), "actions").length, 1);
}
{ // askq 单选: 6 项 → radio_buttons; 哨兵项 exclusive; 长文案 → 上面列完整选项
  const longLabel = "这是一个非常长的选项文案".repeat(8);
  const askq: Card = {
    id: "t-askq", from: { label: "🧙 .a" }, title: "🤔 选哪个", body: "**题面** 正文",
    choice: {
      name: "q", multi: false, submit: { key: "askq|submit|t-askq", label: "提交" },
      options: [
        { id: "0", label: longLabel, short: "A", hint: "说明 A" }, { id: "1", label: "乙", short: "B" },
        { id: "__chat__", label: "💬 聊聊这个", exclusive: true }, { id: "__cli__", label: "🖥️ 去 CLI 中处理", exclusive: true },
      ],
    },
  };
  const bs = blocksOf(askq);
  const q = find(bs, "actions").find((b) => parseBlockId(b.block_id)?.role === "q")!;
  const el = (q.elements as Array<Record<string, unknown>>)[0]!;
  assert.equal(el.type, "radio_buttons");
  assert.equal(el.action_id, "q:q");
  const opts = el.options as Array<{ text: { text: string }; value: string; description?: { text: string } }>;
  assert.deepEqual(opts.map((o) => o.value), ["o:0", "o:1", "x:__chat__", "x:__cli__"], "exclusive 编进选项 value");
  assert.ok(opts.every((o) => o.text.text.length <= 75 && o.value.length <= 150));
  assert.equal(opts[0]!.description?.text, "说明 A");
  assert.ok(textOf(bs).includes(longLabel), "被 75 字截断的选项, 完整文案列在上面的 section 里");
  const sub = find(bs, "actions").find((b) => parseBlockId(b.block_id)?.role === "sub")!;
  assert.equal((sub.elements as Array<{ value: string }>)[0]!.value, "askq|submit|t-askq");
  // 多选 → checkboxes; > 10 项 → select (≤ 100)
  assert.equal(((find(blocksOf({ ...askq, choice: { ...askq.choice!, multi: true } }), "actions")[0]!.elements as Array<{ type: string }>)[0]!.type), "checkboxes");
  const many = Array.from({ length: 120 }, (_, i) => ({ id: String(i), label: `选项 ${i}` }));
  const s1 = (find(blocksOf({ ...askq, choice: { ...askq.choice!, options: many } }), "actions")[0]!.elements as Array<{ type: string; options: unknown[] }>)[0]!;
  assert.equal(s1.type, "static_select");
  assert.equal(s1.options.length, 100, "static_select 上限 100");
  const s2 = (find(blocksOf({ ...askq, choice: { ...askq.choice!, multi: true, options: many } }), "actions")[0]!.elements as Array<{ type: string }>)[0]!;
  assert.equal(s2.type, "multi_static_select");
}
{ // plan / confirm / ask / tool-detail / codex 审查 / 处理中
  const plan: Card = { id: "t-plan", title: "📋 计划审批", subtitle: "请确认", body: "## 步骤\n1. **a**\n2. b\n\n" + "长".repeat(7000), buttons: [{ key: "plan|rework", label: "✏️ 继续改" }, { key: "plan|ok", label: "✅ 同意", tone: "danger" }] };
  const bs = blocksOf(plan);
  assert.ok(find(bs, "section").every((b) => !b.text || (b.text as { text: string }).text.length <= 3000), "section 文本 ≤ 3000 字符");
  assert.ok(bs.length <= 50);
  const confirm: Card = { id: "t-confirm", from: { label: "🧙 .x" }, title: "确认写入?", quote: { text: "wrc.x = 1" }, buttons: [{ key: "confirm|no", label: "❌ 不改" }, { key: "confirm|yes", label: "✅ 确认写入", tone: "danger" }] };
  assert.equal(find(blocksOf(confirm), "actions").length, 1);
  const ask: Card = { id: "ASK-1", title: "要继续吗", subtitle: "detail", buttons: [{ key: "ASK|1|yes", label: "是" }, { key: "ASK|1|no", label: "否", tone: "danger" }] };
  assert.equal(find(blocksOf(ask), "actions").length, 1);
  const tool: Card = { id: "TOOL-1", title: "🔧 本轮工具调用", subtitle: "12 次", buttons: [{ key: "TOOL_DETAIL|turn1", label: "查看详情", tone: "primary" }] };
  assert.equal(((find(blocksOf(tool), "actions")[0]!.elements as Array<{ style: string }>)[0]!).style, "primary");
  const codex: Card = {
    id: "codex-hook-review:1", from: { label: "Codex" }, title: "hook 信任审查",
    choice: { name: "action", multi: false, submit: { key: "codex-hook-review:1:submit", label: "请选择" }, options: [{ id: "review", label: "先看看" }, { id: "trust", label: "信任" }, { id: "skip", label: "跳过" }] },
  };
  const cb = blocksOf(codex);
  assert.equal(((find(cb, "actions")[0]!.elements as Array<{ action_id: string }>)[0]!).action_id, "q:action");
  const prog: Card = { id: "codex-hook-review:1", title: "处理中", choice: { name: "status", multi: false, submit: { key: "x", label: "处理中…" }, options: [{ id: "pending", label: "请稍候" }] } };
  assert.equal(find(blocksOf(prog), "actions").length, 2);
  const bare: Card = { id: "t-bare", title: "纯展示" };
  assert.deepEqual(find(blocksOf(bare), "actions"), [], "没有按钮 / 选项 = 纯展示卡");
}
{ // Block Kit 上限: 一张塞满的卡也不越界
  const huge: Card = {
    id: "t-huge", from: { label: "x".repeat(500) }, title: "T".repeat(500), subtitle: "s".repeat(5000),
    facts: Array.from({ length: 30 }, (_, i) => ({ label: `l${i}`, value: "v".repeat(3000) })),
    links: Array.from({ length: 30 }, (_, i) => ({ label: `L${i}`, url: `https://e.com/${i}` })),
    menu: { items: Array.from({ length: 9 }, (_, i) => ({ key: `m${i}`, label: "M".repeat(200) })) },
    buttons: Array.from({ length: 40 }, (_, i) => ({ key: `b${i}`, label: "B".repeat(200) })),
  };
  const m = renderBlocks(huge);
  assert.ok(m.blocks.length <= 50);
  const flat = JSON.stringify(m);
  const els = m.blocks.filter((b) => b.type === "actions").flatMap((b) => b.elements as Array<{ text: { text: string } }>);
  assert.ok(els.length <= 25 && els.every((e) => e.text.text.length <= 75), "actions ≤ 25 个元素, 按钮文案 ≤ 75");
  assert.ok((m.blocks.find((b) => b.accessory)!.accessory as { options: unknown[] }).options.length <= 5, "overflow ≤ 5 项");
  assert.ok(m.blocks.find((b) => b.fields)!.fields!.length <= 10, "fields ≤ 10");
  assert.ok(m.blocks.filter((b) => b.type === "section" && b.text).every((b) => (b.text as { text: string }).text.length <= 3000));
  assert.ok(flat.length > 0 && m.text.length <= 200);
}
ok("renderBlocks: 对照表全部卡型 + Block Kit 上限");

// ── 5. 点击解析 ──────────────────────────────────────────────────────
{
  const fake = createFakeSlack();
  const tr = createSlackTransport({ cfg: cfgOf(), log, client: fake.api, inboxDir: join(tmp, "inbox") });
  const actions: CardAction[] = [];
  await tr.start({ message: () => undefined, action: (a) => { actions.push(a); }, lifecycle: () => undefined });
  const askq: Card = {
    id: "k-askq", title: "选", choice: {
      name: "q", multi: true, submit: { key: "submit|k-askq", label: "提交" },
      options: [{ id: "0", label: "甲" }, { id: "1", label: "乙" }, { id: "__cli__", label: "去 CLI", exclusive: true }],
    },
  };
  await tr.sendCard(addrOfRoom(GROUP)!, askq);
  await tr.sendCard(addrOfRoom(GROUP)!, approval);
  // 选项变动 (checkbox 勾选) 只 ack, 不合成点击
  const interim = fake.clickPayload(askq, "submit|k-askq", ["o:0"]) as { actions: Array<Record<string, unknown>> };
  const qBlock = fake.cardMessage("k-askq")!.blocks!.find((b) => parseBlockId((b as SlackBlock).block_id)?.role === "q") as SlackBlock;
  fake.emitInteractive({ ...interim, actions: [{ action_id: "q:q", block_id: qBlock.block_id, type: "checkboxes", selected_options: [{ value: "o:0" }] }] });
  assert.equal(actions.length, 0);
  assert.equal(fake.acks.filter((a) => a === "interactive").length, 1, "选项变动也 ack");
  // 提交: 多选
  fake.emitInteractive(fake.clickPayload(askq, "submit|k-askq", ["o:0", "o:1"]));
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0]!.selections, [{ question: "q", ids: ["0", "1"] }]);
  assert.equal(actions[0]!.key, "submit|k-askq");
  assert.equal(actions[0]!.card, "k-askq");
  assert.equal(actions[0]!.actor, `slack:${ALICE}`);
  assert.equal(actions[0]!.at, 1700000999123);
  assert.deepEqual(actions[0]!.addr, { kind: "group", chat: "C0123ABCD" });
  assert.deepEqual(actions[0]!.handle.data, { channel: "C0123ABCD", ts: fake.cardMessage("k-askq")!.ts });
  // exclusive 哨兵: 选了它就只剩它
  fake.emitInteractive(fake.clickPayload(askq, "submit|k-askq", ["o:0", "x:__cli__"]));
  assert.deepEqual(actions[1]!.selections, [{ question: "q", ids: ["__cli__"] }], "哨兵项与别的选项互斥");
  // 什么都没选
  fake.emitInteractive(fake.clickPayload(askq, "submit|k-askq", []));
  assert.deepEqual(actions[2]!.selections, [{ question: "q", ids: [] }]);
  // 按钮卡 / 菜单 (overflow)
  fake.emitInteractive(fake.clickPayload(approval, "t-approval|allow"));
  assert.deepEqual([actions[3]!.key, actions[3]!.selections], ["t-approval|allow", []]);
  fake.emitInteractive(fake.clickPayload(approval, "expand|t-approval"));
  assert.equal(actions[4]!.key, "expand|t-approval", "overflow 菜单项 → key");
  // 话题里的卡 → thread 地址; DM 里的卡 → direct
  fake.emitInteractive(fake.clickPayload(approval, "t-approval|deny", [], { thread_ts: "1700000000.000100" }));
  assert.deepEqual(actions[5]!.addr, { kind: "thread", container: "C0123ABCD", root: "1700000000.000100" });
  assert.deepEqual(actions[5]!.handle.data, { channel: "C0123ABCD", ts: fake.cardMessage("t-approval")!.ts, thread_ts: "1700000000.000100" });
  const dmClick = fake.clickPayload(approval, "t-approval|deny") as Record<string, unknown>;
  const dm = clickOf({ ...dmClick, channel: { id: "D0DM000001" }, container: { type: "message", message_ts: "1.1", channel_id: "D0DM000001" }, message: { ts: "1700000001.000001" } });
  assert.equal(dm.kind, "action");
  if (dm.kind === "action") assert.deepEqual(dm.action.addr, { kind: "direct", chat: ALICE });
  // 不是我们的卡 / 别的 payload: 只 ack
  const n = actions.length;
  fake.emitInteractive({ type: "block_actions", user: { id: ALICE }, channel: { id: "C1" }, message: { ts: "1.1" }, actions: [{ action_id: "x", block_id: "someone-else", value: "v", type: "button" }] });
  fake.emitInteractive({ type: "view_submission", user: { id: ALICE } });
  assert.equal(actions.length, n);
  assert.equal(clickOf({ type: "block_actions", actions: [] }).kind, "ignore");
  // 改卡: 点击带来的句柄 → chat.update, 整张新卡 (换 block_id); 团队禁止编辑 → false 不抛
  const done: Card = { ...approval, menu: undefined, buttons: [{ key: "noop:t-approval", label: "✅ 已放行", inert: true }] };
  assert.equal(await tr.updateCard(actions[3]!, done), true);
  const u = fake.updates.at(-1)!;
  assert.equal(u.ts, fake.cardMessage("t-approval")!.ts);
  assert.ok(textOf(u.blocks as SlackBlock[]).includes("已放行"));
  assert.equal(await tr.updateCard({ transport: "slack", card: "t-approval", addr: addrOfRoom(GROUP)!, msgId: u.ts }, done), true, "CardRef 靠 msgId 也能改");
  assert.equal(await tr.updateCard({ transport: "slack", card: "t-approval", addr: addrOfRoom(GROUP)! }, done), false, "CardRef 没有 msgId = false");
  fake.failUpdates("edit_window_closed");
  assert.equal(await tr.updateCard(actions[3]!, done), false);
  await tr.stop();
}
ok("点击: 按钮 / 菜单 / 多选提交 / 哨兵互斥 / 选项变动 / 话题 + DM 地址 / 改卡");

// ── 6. 入站归一化 ────────────────────────────────────────────────────
{
  const ctx = { botUserId: BOT };
  const l = humanLineOf(msgEvent(), ctx)!;
  assert.deepEqual([l.transport, l.addr, l.isDm, l.sender.id, l.msgId, l.at, l.text, l.mentionsBot, l.mentionsOthers], ["slack", { kind: "group", chat: "C0123ABCD" }, false, `slack:${ALICE}`, "1355517523.000005", 1355517523000, "Hello world", false, []]);
  assert.deepEqual(JSON.parse(JSON.stringify(l.handle)), l.handle, "ReplyHandle JSON 往返");
  // app_mention 样例 (docs): @机器人 被剥掉, mentionsBot
  const am = humanLineOf({ type: "app_mention", user: "U061F7AUR", text: "<@U0LAN0Z89> is it everything a river should be?", ts: "1515449522.000016", channel: "C123ABC456", event_ts: "1515449522000016" }, { botUserId: "U0LAN0Z89" })!;
  assert.deepEqual([am.text, am.mentionsBot, am.isDm], ["is it everything a river should be?", true, false]);
  // 提及别人
  const ment = humanLineOf(msgEvent({ text: `<@${BOT}> ask <@U0OTHER01> and <@W0OTHER02|bob>` }), ctx)!;
  assert.deepEqual([ment.mentionsBot, ment.mentionsOthers, ment.text], [true, ["slack:U0OTHER01", "slack:W0OTHER02"], "ask @U0OTHER01 and @bob"]);
  // DM: direct 地址 (chat = 对方 user id), 话题不另开 room
  const dm = humanLineOf(msgEvent({ channel: "D0DM000001", channel_type: "im", thread_ts: "1355517000.000001" }), ctx)!;
  assert.deepEqual([dm.addr, dm.isDm, dm.replyTo], [{ kind: "direct", chat: ALICE }, true, { id: "1355517000.000001" }]);
  // 频道话题回复: thread 地址 + replyTo
  const th = humanLineOf(msgEvent({ thread_ts: "1700000000.000100", ts: "1700000005.000200" }), ctx)!;
  assert.deepEqual([th.addr, th.replyTo, th.handle!.data], [{ kind: "thread", container: "C0123ABCD", root: "1700000000.000100" }, { id: "1700000000.000100" }, { channel: "C0123ABCD", ts: "1700000005.000200", thread_ts: "1700000000.000100" }]);
  // 话题根自己 (thread_ts === ts) 仍是顶层
  assert.deepEqual(humanLineOf(msgEvent({ thread_ts: "1355517523.000005" }), ctx)!.addr, { kind: "group", chat: "C0123ABCD" });
  // 私有频道 / 多人 DM 都是 group
  assert.equal(humanLineOf(msgEvent({ channel: "G0PRIV0001", channel_type: "group" }), ctx)!.addr.kind, "group");
  assert.equal(humanLineOf(msgEvent({ channel: "G0MPIM0001", channel_type: "mpim" }), ctx)!.addr.kind, "group");
  // 过滤: 自己 / 别的 bot / 编辑 / 删除 / 入群 / 无 user
  assert.equal(humanLineOf(msgEvent({ user: BOT }), ctx), undefined);
  assert.equal(humanLineOf(msgEvent({ bot_id: "B0BOT", subtype: "bot_message" }), ctx), undefined);
  assert.equal(humanLineOf(msgEvent({ subtype: "message_changed" }), ctx), undefined);
  assert.equal(humanLineOf(msgEvent({ subtype: "message_deleted" }), ctx), undefined);
  assert.equal(humanLineOf(msgEvent({ subtype: "channel_join" }), ctx), undefined);
  assert.equal(humanLineOf(msgEvent({ user: undefined }), ctx), undefined);
  assert.equal(humanLineOf({ type: "reaction_added" }, ctx), undefined);
  assert.ok(humanLineOf(msgEvent({ subtype: "thread_broadcast" }), ctx), "thread_broadcast 是人话");
  // 文件 (docs file_share 样例的 file 对象形状); 外链文件不收; 只有 id 的退成 slack-file:
  const file = { id: "F0RDC39U1", name: "ghostrap.png", mimetype: "image/png", size: 196920, mode: "hosted", is_external: false, url_private: "https://files.slack.com/files-pri/T061EG9R6-F0RDC39U1/ghostrap.png", url_private_download: "https://files.slack.com/files-pri/T061EG9R6-F0RDC39U1/download/ghostrap.png" };
  const fl = humanLineOf(msgEvent({ text: "We got one!", files: [file, { id: "F0EXT", mode: "external", is_external: true, url_private: "https://evil.example.com/a" }, { id: "F0CHECK", file_access: "check_file_info", name: "a.pdf", mimetype: "application/pdf" }] }), ctx)!;
  assert.deepEqual(fl.files, [
    { kind: "image", ref: file.url_private_download, name: "ghostrap.png", mime: "image/png", size: 196920 },
    { kind: "file", ref: "slack-file:F0CHECK", name: "a.pdf", mime: "application/pdf" },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(fl.files)), fl.files);
  assert.equal(humanLineOf(msgEvent({ subtype: "file_share", files: [file] }), ctx)!.files.length, 1, "旧 file_share 子类型照收");
  // botName: 非结构化 @名字
  const named = humanLineOf(msgEvent({ text: "@agentteam 在吗" }), { botUserId: BOT, botName: "agentteam" })!;
  assert.deepEqual([named.mentionsBot, named.text], [true, "在吗"]);
  assert.equal(humanLineOf(msgEvent({ text: "email me@agentteam.io" }), { botUserId: BOT, botName: "agentteam" })!.mentionsBot, false, "邮箱里的 @ 不算");
  assert.equal(dedupKey(msgEvent()), "C0123ABCD:1355517523.000005");
  assert.equal(dedupKey({ text: "x" }), undefined);
  assert.equal(isSlackFileUrl("https://files.slack.com/a"), true);
  for (const bad of ["http://files.slack.com/a", "https://evil.example.com/a", "https://files.slack.com.evil.com/a", "https://u:p@files.slack.com/a", "not a url"]) assert.equal(isSlackFileUrl(bad), false, bad);
}
ok("入站: message / app_mention / DM / 话题 / 过滤 / 文件 / 提及");

// ── 7. 传输行为 ──────────────────────────────────────────────────────
const boot = async (over: Partial<typeof cfg> = {}): Promise<{ fake: FakeSlack; tr: Transport; lines: HumanLine[]; actions: CardAction[]; states: string[] }> => {
  const fake = createFakeSlack();
  const tr = createSlackTransport({ cfg: cfgOf(over), log, client: fake.api, inboxDir: join(tmp, "inbox") });
  const lines: HumanLine[] = [];
  const actions: CardAction[] = [];
  const states: string[] = [];
  await tr.start({ message: (l) => { lines.push(l); }, action: (a) => { actions.push(a); }, lifecycle: (e) => { states.push(e.state); } });
  return { fake, tr, lines, actions, states };
};
{ // 事件: 先 ack 再处理; message + app_mention 去重; 自己的消息不回灌
  const { fake, tr, lines, states } = await boot();
  assert.deepEqual(states, ["up"]);
  const both = { channel: "C0123ABCD", user: ALICE, text: `<@${BOT}> hi`, ts: "1700000100.000001" };
  fake.emitEvent("message", { ...both, channel_type: "channel" });
  fake.emitEvent("app_mention", both);
  assert.equal(lines.length, 1, "同一条的 message 与 app_mention 只进一次");
  assert.deepEqual(fake.acks, ["message:1700000100.000001", "app_mention:1700000100.000001"], "两个事件都 ack");
  assert.equal(lines[0]!.mentionsBot, true);
  fake.emitEvent("message", { channel: "C0123ABCD", user: BOT, text: "我自己说的", ts: "1700000101.000001", channel_type: "channel" });
  assert.equal(lines.length, 1);
  assert.equal(fake.acks.length, 3, "被过滤的事件也要 ack, 否则 Slack 会重发");
  fake.emitState("disconnected", "refresh");
  assert.equal(tr.status().up, false);
  assert.equal(tr.reachable(GROUP), false, "断线时不可达");
  fake.emitState("connected");
  assert.equal(tr.status().up, true);
  assert.deepEqual(states, ["up", "down", "up"]);
  assert.equal(tr.status().detail?.botUserId, BOT);
  await tr.stop();
}
{ // 出站: 话题 / 引用 / DM / 分块 / 上传 / 失败
  const { fake, tr } = await boot();
  const g = addrOfRoom(GROUP)!;
  const th = addrOfRoom(THREAD)!;
  const r = await tr.send(th, { md: "**回话题**" });
  assert.deepEqual([r.ok, fake.posts.at(-1)!.text, fake.posts.at(-1)!.thread_ts, fake.posts.at(-1)!.channel], [true, "*回话题*", "1700000000.000100", "C0123ABCD"]);
  assert.equal(fake.posts.at(-1)!.blocks, undefined);
  // quote: 真 ts → thread_ts 回复; 非 ts 的 id 不能当 thread_ts → 退成文本引用
  await tr.send(g, { md: "回这条", quote: { id: "1700000050.000300", text: "原话" } });
  assert.deepEqual([fake.posts.at(-1)!.thread_ts, fake.posts.at(-1)!.text], ["1700000050.000300", "回这条"]);
  await tr.send(g, { md: "回那条", quote: { id: "7aeb85fc.813", text: "原话\n第二行" } });
  assert.deepEqual([fake.posts.at(-1)!.thread_ts, fake.posts.at(-1)!.text], [undefined, "> 原话\n> 第二行\n\n回那条"]);
  await tr.send(th, { md: "话题里引用", quote: { text: "某句" } });
  assert.equal(fake.posts.at(-1)!.thread_ts, "1700000000.000100");
  assert.ok(fake.posts.at(-1)!.text.startsWith("> 某句"));
  // DM: 先 conversations.open (只开一次)
  await tr.send(addrOfRoom(DIRECT)!, { md: "私聊" });
  await tr.send(addrOfRoom(DIRECT)!, { md: "再来" });
  assert.deepEqual(fake.opened, [ALICE], "DM 频道只 open 一次");
  assert.equal(fake.posts.at(-1)!.channel, `D0${ALICE.slice(2)}`);
  // 长文本分块: 每块 ≤ 4000 字符 / 12000 字节, 全在同一话题
  const before = fake.posts.length;
  const long = Array.from({ length: 900 }, (_, i) => `第 ${i} 行 ${"字".repeat(5)}`).join("\n");
  const lr = await tr.send(th, { md: long });
  const sent = fake.posts.slice(before);
  assert.ok(sent.length >= 2 && lr.msgIds?.length === sent.length && lr.msgId === lr.msgIds![0]);
  assert.ok(sent.every((p) => p.text.length <= 4000 && Buffer.byteLength(p.text) <= SLACK_CAPS.maxTextBytes && p.thread_ts === "1700000000.000100"));
  assert.equal(sent.map((p) => p.text).join("\n"), long);
  // 空消息 = 不发, ok
  const nb = fake.posts.length;
  assert.deepEqual(await tr.send(g, { md: "  " }), { ok: true, reason: "empty" });
  assert.equal(fake.posts.length, nb);
  // 附件: files.uploadV2 带 channel_id + thread_ts; 文本先发
  const dir = mkdtempSync(join(tmp, "up-"));
  await tr.send(th, { md: "见附件", files: [{ path: join(dir, "a.png"), kind: "image", name: "a.png", caption: "**图**" }] });
  assert.deepEqual(fake.uploads.at(-1), { channel: "C0123ABCD", thread_ts: "1700000000.000100", path: join(dir, "a.png"), filename: "a.png", initial_comment: "*图*" });
  await tr.send(g, { md: "", files: [{ path: "/x/b.pdf", kind: "file", name: "b.pdf" }] });
  assert.deepEqual(fake.uploads.at(-1), { channel: "C0123ABCD", path: "/x/b.pdf", filename: "b.pdf" });
  // 失败: retryable 来自平台错误
  fake.failNextPost("ratelimited", true);
  assert.deepEqual(await tr.send(g, { md: "x" }), { ok: false, reason: "ratelimited", retryable: true });
  fake.failNextPost("not_in_channel", false);
  assert.deepEqual(await tr.send(g, { md: "x" }), { ok: false, reason: "not_in_channel", retryable: false });
  // 卡片: 超长 id 拒发; invalid_blocks → 退成文本
  assert.equal((await tr.sendCard(g, { id: "x".repeat(300), title: "t" })).ok, false);
  fake.failNextPost("invalid_blocks", false);
  const fb = await tr.sendCard(g, { id: "fb", title: "放行吗", buttons: [{ key: "a", label: "是" }] });
  assert.equal(fb.ok, true, "Slack 拒了 blocks → 退成纯文本照发");
  assert.ok(fake.posts.at(-1)!.blocks === undefined && fake.posts.at(-1)!.text.includes("放行吗") && fake.posts.at(-1)!.text.includes("【1】"));
  fake.failNextPost("channel_not_found", false);
  assert.deepEqual(await tr.sendCard(g, { id: "fb2", title: "t" }), { ok: false, reason: "channel_not_found", retryable: false });
  await tr.stop();
  assert.equal(fake.connected(), false);
}
{ // createThread: 顶层发一条 = 开新话题, 返回其 ts; 余下块 / 附件挂进话题
  const { fake, tr } = await boot();
  const r = await tr.createThread!("C0123ABCD", { md: "新话题", files: [{ path: "/x/c.txt", kind: "file", name: "c.txt" }] });
  assert.equal(r.ok, true);
  assert.equal(fake.posts.at(-1)!.thread_ts, undefined, "根帖是顶层消息");
  assert.equal(r.root, fake.posts.at(-1)!.ts);
  assert.equal(fake.uploads.at(-1)!.thread_ts, r.root, "附件挂进新话题");
  const room = roomOfAddr({ kind: "thread", container: "C0123ABCD", root: r.root! });
  assert.deepEqual([tr.owns(room), kindOf(room)], [true, "thread"], "root 拼成的 room id 合法");
  const big = await tr.createThread!("C0123ABCD", { md: "段\n".repeat(3000) });
  const rootPost = fake.posts.find((p) => p.ts === big.root)!;
  assert.equal(rootPost.thread_ts, undefined);
  assert.ok(fake.posts.filter((p) => p.thread_ts === big.root).length >= 1, "长内容的后续块挂进话题");
  assert.equal((await tr.createThread!("C0123ABCD", { md: "" })).ok, false);
  await tr.stop();
}
{ // 占位: 「⏳」→ chat.update 覆盖; 长答复余下的接在同一话题; close 收尾; 句柄 JSON 往返
  const { fake, tr, lines } = await boot();
  fake.emitEvent("message", msgEvent({ thread_ts: "1700000000.000100", ts: "1700000009.000001" }));
  const h = lines[0]!.handle!;
  const p = await tr.placeholder!.open(JSON.parse(JSON.stringify(h)))!;
  assert.ok(p);
  assert.deepEqual(fake.posts.at(-1), { channel: "C0123ABCD", text: "⏳ …", thread_ts: "1700000000.000100", ts: fake.posts.at(-1)!.ts });
  assert.deepEqual(JSON.parse(JSON.stringify(p)), p);
  assert.equal(await tr.placeholder!.cover(p!, "**答复**"), true);
  assert.deepEqual(fake.updates.at(-1), { channel: "C0123ABCD", ts: fake.posts.at(-1)!.ts, text: "*答复*", blocks: [] });
  const n = fake.posts.length;
  assert.equal(await tr.placeholder!.cover(p!, "行\n".repeat(4000)), true);
  assert.ok(fake.posts.length > n && fake.posts.slice(n).every((x) => x.thread_ts === "1700000000.000100"));
  await tr.placeholder!.close(p!);
  assert.ok(fake.updates.at(-1)!.text.includes("本轮已结束"));
  const u = fake.updates.length;
  await tr.placeholder!.close(h); // 入站句柄不是占位: 不动别人的消息
  assert.equal(fake.updates.length, u);
  assert.equal(await tr.placeholder!.cover({ transport: "slack", data: null }, "x"), false);
  assert.equal(await tr.placeholder!.open({ transport: "slack", data: { nope: 1 } }), undefined);
  fake.failUpdates("message_not_found");
  assert.equal(await tr.placeholder!.cover(p!, "x"), false, "覆盖失败 = false, 不抛");
  await tr.stop();
}
{ // 下载: 只认 files.slack.com; slack-file:<id> 现取地址; 外链 / HTML 登录页 / 超限 拒绝; 落盘进 inbox
  const { fake, tr } = await boot();
  const good = await tr.download({ kind: "image", ref: "https://files.slack.com/files-pri/T0-F1/a.png", name: "a.png", mime: "image/png" });
  assert.equal(good.ok, true);
  if (good.ok) { assert.ok(good.path.startsWith(join(tmp, "inbox"))); assert.ok(good.path.endsWith("a.png")); assert.equal(readFileSync(good.path).length, fake.fileBody.buf.length); }
  const viaId = await tr.download({ kind: "file", ref: "slack-file:F0GOOD", name: "x.png" });
  assert.equal(viaId.ok, true);
  assert.ok(fake.fetched.at(-1)!.startsWith("https://files.slack.com/files-pri/T0TEAM001-F0GOOD"));
  const n = fake.fetched.length;
  for (const ref of ["https://evil.example.com/x", "http://files.slack.com/x", "slack-file:F0EXTERNAL", "fake:missing"]) {
    const r = await tr.download({ kind: "file", ref });
    assert.equal(r.ok, false, ref);
  }
  assert.equal(fake.fetched.length, n, "不在白名单的地址从不发请求 (bot token 不外泄)");
  fake.fileBody.contentType = "text/html; charset=utf-8";
  const html = await tr.download({ kind: "file", ref: "https://files.slack.com/files-pri/T0-F1/a.png", mime: "image/png" });
  assert.deepEqual([html.ok, !html.ok && html.reason.includes("files:read")], [false, true], "缺 files:read 时 Slack 回登录页, 不能当文件存");
  fake.fileBody.contentType = "image/png";
  assert.equal((await tr.download({ kind: "file", ref: "https://files.slack.com/x", size: 1e10 })).ok, false);
  await tr.stop();
}
{ // 人名解析 / 未 start 时出站 = 可重试失败 / registry 接线
  const fake = createFakeSlack();
  const cold = createSlackTransport({ cfg: cfgOf(), log }); // 没注入 client、没 start: 不碰网络, 出站 = 可重试失败
  assert.deepEqual(await cold.send(addrOfRoom(GROUP)!, { md: "x" }), { ok: false, reason: "not started", retryable: true });
  assert.equal(await cold.updateCard({ transport: "slack", card: "c", addr: addrOfRoom(GROUP)!, msgId: "1.1" }, { id: "c", title: "t" }), false);
  assert.equal(cold.reachable(GROUP), false);
  const tr = createSlackTransport({ cfg: cfgOf(), log, client: fake.api });
  const reg = createTransportRegistry();
  reg.register(tr);
  await reg.start({ message: () => undefined, action: () => undefined, lifecycle: () => undefined });
  assert.equal(reg.of(GROUP), tr, "registry 按 owns 认领 slack: room");
  assert.equal(reg.of("chat:wrABC"), undefined, "没注册企微时旧 id 无主");
  assert.equal((await reg.send(THREAD, { md: "经 registry" })).ok, true);
  assert.equal((await reg.sendCard(DIRECT, { id: "r1", title: "t", buttons: [{ key: "k", label: "L" }] })).ok, true);
  assert.equal(await tr.resolveName!(`slack:${ALICE}`), "alice");
  assert.equal(await tr.resolveName!("slack:U0NOBODY1"), undefined);
  await reg.stop();
}
ok("传输行为: ack 在前 / 去重 / 话题 / 引用 / DM / 分块 / 上传 / 占位 / 下载安全 / registry");

// 起不来 (token 无效 → connect 抛) = start reject, 由 registry 记成 fatal
{
  const fake = createFakeSlack();
  const tr = createSlackTransport({ cfg: cfgOf(), log, client: { ...fake.api, connect: async () => { throw new Error("invalid_auth"); } } });
  const reg = createTransportRegistry();
  reg.register(tr);
  const seen: string[] = [];
  await reg.start({ message: () => undefined, action: () => undefined, lifecycle: (e) => { seen.push(`${e.state}:${e.reason}`); } });
  assert.deepEqual(seen, ["fatal:invalid_auth"]);
  assert.equal(tr.status().up, false);
}
ok("start 失败 → registry 记 fatal");

rmSync(tmp, { recursive: true, force: true });
console.log("transport-slack: all assertions passed");
