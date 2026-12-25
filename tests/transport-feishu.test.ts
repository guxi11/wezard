// 飞书传输适配器 (daemon/transport/feishu): 全程假 client, 不联网。
//   1. 契约 runTransportContract (假 client 的 rig)
//   2. 寻址 / md 分块 / 卡片渲染 (覆盖 shared/transport.ts「现有卡 → Card」对照表里所有卡型)
//   3. 入站归一化 (事件样例照官方文档的 JSON)
//   4. 点击回调 → CardAction
//   5. 适配器行为: 出站路径 (create / reply / 话题 / 引用 / 附件) · 占位 · 改卡 · 去重 · 启动失败 · 历史
import assert from "node:assert/strict";
import { cardAck, menuReplyToAction } from "../shared/card.js";
import { kindOf } from "../shared/room-kind.js";
import { capsProblems, pickedIds, type Card, type CardAction, type HumanLine, type InboundSink } from "../shared/transport.js";
import { addrOf, humanId, roomOf } from "../daemon/transport/feishu/addr.js";
import { actionOfCallback, clipBytes, larkCardJson, renderLarkCard } from "../daemon/transport/feishu/card.js";
import { humanLineOf } from "../daemon/transport/feishu/inbound.js";
import { chunkMd, postContent, toLarkMd } from "../daemon/transport/feishu/md.js";
import { FEISHU_CAPS, createFeishuTransport, renderHistory } from "../daemon/transport/feishu/transport.js";
import { BOT_OPEN_ID, asCardEvent, asMessageEvent, cardEventFixture, createFakeLark, createFeishuRig, messageEventFixture } from "./support/fake-lark-client.js";
import { runTransportContract } from "./support/transport-contract.js";
import pino from "pino";

type J = Record<string, any>;
const ok = (what: string): void => console.log(`  ✓ ${what}`);
const CFG = { appId: "cli_a5fb0ae6a4000000", appSecret: "s", domain: "feishu" as const, botName: "" };
const log = pino({ level: "silent" });

// ── 1. 契约 ──────────────────────────────────────────────────────────
await runTransportContract("feishu", () => createFeishuRig());
assert.deepEqual(capsProblems(FEISHU_CAPS), []);
ok("caps 自洽");

// ── 2a. 寻址 ─────────────────────────────────────────────────────────
for (const [room, kind] of [["feishu:chat:oc_1", "group"], ["feishu:user:ou_a", "direct"], ["feishu:thread:oc_1/om_r", "thread"]] as const) {
  const a = addrOf(room)!;
  assert.equal(a.kind, kind);
  assert.equal(roomOf(a), room);
  assert.equal(kindOf(room), kind, "与 room-kind 推断一致");
}
assert.deepEqual(addrOf("feishu:thread:oc_1/om_r"), { kind: "thread", container: "oc_1", root: "om_r" });
for (const bad of ["feishu:thread:oc_1", "feishu:thread:/om_r", "feishu:thread:oc_1/", "feishu:foo:x", "chat:wrABC", "slack:chat:C1", "dm:a|b"]) assert.equal(addrOf(bad), undefined, bad);
assert.equal(humanId("ou_x"), "feishu:ou_x");
ok("room id 编码互逆 / 与 room-kind 一致 / 畸形 id 拒绝");

// ── 2b. md 分块 ──────────────────────────────────────────────────────
const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
assert.deepEqual(chunkMd("hi", 100), ["hi"]);
assert.deepEqual(chunkMd("", 100), []);
{
  const text = Array.from({ length: 60 }, (_, i) => `第 ${i} 行: ${"字".repeat(20)}`).join("\n");
  const cs = chunkMd(text, 300);
  assert.ok(cs.length > 1 && cs.every((c) => bytes(c) <= 300), "每块 ≤ max");
  assert.equal(cs.join("\n"), text, "无围栏时按行断开, 拼回等于原文");
}
{
  const one = "长".repeat(1000); // 一行超长 → 按码点硬切
  const cs = chunkMd(one, 100);
  assert.ok(cs.every((c) => bytes(c) <= 100) && cs.join("") === one);
}
{
  const code = ["```ts", ...Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`), "```", "尾巴"].join("\n");
  const cs = chunkMd(code, 200);
  assert.ok(cs.length > 1 && cs.every((c) => bytes(c) <= 200), "含围栏的块也 ≤ max");
  for (const c of cs.slice(0, -1)) {
    const fences = c.split("\n").filter((l) => /^```/.test(l)).length;
    assert.equal(fences % 2, 0, `断在围栏里的块要自己收口:\n${c}`);
  }
  assert.ok(cs[1]!.startsWith("```ts"), "下一块重开同一围栏");
  assert.ok(cs.join("\n").includes("const v39 = 39;") && cs.at(-1)!.includes("尾巴"));
}
assert.equal(toLarkMd("a\r\nb\n\n\n\n\n\nc  \n"), "a\nb\n\n\nc");
assert.deepEqual(JSON.parse(postContent("**x**")), { zh_cn: { content: [[{ tag: "md", text: "**x**" }]] } });
ok("md: 按字节分块 / 围栏代码块不劈开 / post.md 内容结构");

// ── 2c. 卡片渲染: 对照表里的每种卡 ───────────────────────────────────
const approval: Card = {
  id: "req1", from: { label: "👮 .TessQuincy0", tone: "alert" }, title: "放行 Bash?",
  quote: { text: "rm -rf `pwd`/```x```", url: "https://x/detail?id=1" },
  facts: [{ label: "危险", value: "rm -rf" }, { label: "审核", value: "模型认为有风险" }],
  menu: { label: "更多", items: [{ key: "expand|req1", label: "📄 展开完整命令" }] },
  links: [{ label: "🔍 完整命令 · 详情", url: "https://x/detail?id=1" }],
  buttons: [
    { key: "req1|deny", label: "❌ 拒绝", tone: "danger" },
    { key: "req1|window", label: "⏱ 10 分钟" },
    { key: "req1|allow", label: "✅ 允许", tone: "primary" },
  ],
};
const resolved: Card = { ...approval, menu: undefined, buttons: [{ key: "noop:req1", label: "✅ 已允许", inert: true }] };
const windowDone: Card = { ...approval, from: { label: "👮 .t" }, menu: undefined, buttons: [{ key: "cancel_window:chat:wr1", label: "⏱ 取消自动通过" }] };
const askq: Card = {
  id: "q1", from: { label: "👮 .t" }, title: "🤔 选哪个?", body: "**题面** 多行\n- a\n- b",
  choice: {
    name: "q", multi: false, submit: { key: "askq_submit:q1", label: "提交" },
    options: [
      { id: "0", label: "方案甲", short: "A", hint: "快但糙" },
      { id: "1", label: "方案乙", short: "B" },
      { id: "__chat__", label: "💬 聊聊这个", exclusive: true },
      { id: "__cli__", label: "🖥️ 去 CLI 中处理", exclusive: true },
    ],
  },
};
const askqMulti: Card = { ...askq, id: "q2", choice: { ...askq.choice!, multi: true } };
const plan: Card = {
  id: "plan1", title: "📋 计划审批", subtitle: "请审阅", body: "# 计划\n1. a\n2. b",
  buttons: [{ key: "plan|edit", label: "✏️ 继续改" }, { key: "plan|ok", label: "✅ 同意", tone: "danger" }],
};
const confirm: Card = { id: "c1", from: { label: "👮 .t" }, title: "config_set 放权", quote: { text: "approval.mode: auto" }, buttons: [{ key: "c1|no", label: "❌ 不改" }, { key: "c1|yes", label: "✅ 确认写入", tone: "primary" }] };
const askUser: Card = { id: "ASK1", title: "要继续吗", subtitle: "详细说明", buttons: [{ key: "ASK|ASK1|a", label: "是", tone: "primary" }, { key: "ASK|ASK1|b", label: "否", tone: "default" }] };
const toolDetail: Card = { id: "td1", title: "本轮工具调用", subtitle: "5 次", buttons: [{ key: "TOOL_DETAIL|t1", label: "查看详情", tone: "primary" }] };
const hookReview: Card = { id: "hk1", from: { label: "Codex" }, title: "hook 信任审查", choice: { name: "action", multi: false, submit: { key: "codex-hook-review:hk1:submit", label: "请选择" }, options: [{ id: "review", label: "查看" }, { id: "trust", label: "信任" }, { id: "skip", label: "跳过" }] } };
const hookProgress: Card = { id: "hk2", title: "hook 信任审查", choice: { name: "status", multi: false, submit: { key: "k", label: "处理中…" }, options: [{ id: "pending", label: "请稍候" }] } };
const askqDone: Card = { id: "q1", title: "🤔 选哪个?", subtitle: "选哪个?", buttons: [{ key: "askq_noop:q1", label: "已选: 方案甲", inert: true }] };
const display: Card = { id: "d1", title: "只读卡" };

const allCards = [approval, resolved, windowDone, askq, askqMulti, plan, confirm, askUser, toolDetail, hookReview, hookProgress, askqDone, display];
const flatten = (n: unknown, out: J[] = []): J[] => {
  if (Array.isArray(n)) n.forEach((x) => flatten(x, out));
  else if (n && typeof n === "object") { out.push(n as J); Object.values(n).forEach((x) => flatten(x, out)); }
  return out;
};
for (const c of allCards) {
  const r = renderLarkCard(c) as J;
  assert.equal(r.schema, "2.0", `${c.id}: JSON 2.0`);
  assert.equal(r.config.update_multi, true, `${c.id}: 更新接口要求前后都声明 update_multi`);
  assert.equal(r.header.title.content, c.title);
  assert.ok(Array.isArray(r.body.elements) && r.body.elements.length > 0);
  assert.ok(bytes(larkCardJson(c)) < 30 * 1024, "卡片 < 30KB");
  JSON.parse(larkCardJson(c));
  for (const n of flatten(r)) for (const b of (n.behaviors ?? []) as J[]) if (b.type === "callback") {
    assert.equal(b.value.wz, 1);
    assert.equal(b.value.c, c.id, "回传值带卡 id");
  }
}
{
  const r = renderLarkCard(approval) as J;
  assert.equal(r.header.template, "red", "alert → 红头");
  assert.equal(r.header.subtitle.content, "👮 .TessQuincy0", "身份位进副标题");
  const els = flatten(r);
  const md = els.filter((e) => e.tag === "markdown").map((e) => e.content as string).join("\n");
  assert.ok(md.includes("**危险**: rm -rf") && md.includes("**审核**"), "facts");
  assert.ok(md.includes("[🔍 完整命令 · 详情](https://x/detail?id=1)"), "links");
  assert.ok(md.includes("rm -rf `pwd`") && /````/.test(md), "quote 画成代码块, 围栏比内容里的 ``` 更长");
  assert.ok(md.includes("[🔍 查看详情](https://x/detail?id=1)"), "quote.url");
  const btns = els.filter((e) => e.tag === "button");
  assert.deepEqual(btns.map((b) => b.type), ["danger_filled", "default", "primary_filled"], "tone → 按钮类型");
  assert.deepEqual(btns.map((b) => b.behaviors[0].value.k), ["req1|deny", "req1|window", "req1|allow"]);
  assert.ok(btns.every((b) => !b.disabled));
  assert.equal(els.find((e) => e.tag === "column_set")!.flex_mode, "flow");
  const ov = els.find((e) => e.tag === "overflow")!;
  assert.deepEqual(ov.options.map((o: J) => o.value), ["expand|req1"], "menu → 折叠按钮组, value = key");
}
{
  const r = renderLarkCard(resolved) as J;
  assert.equal(r.header.template, "grey", "全是终态按钮 → 灰头");
  const [b] = flatten(r).filter((e) => e.tag === "button");
  assert.equal(b!.disabled, true, "inert → 禁用");
  assert.equal(flatten(r).some((e) => e.tag === "overflow"), false, "已决卡没有菜单");
  const w = flatten(renderLarkCard(windowDone)).find((e) => e.tag === "button")!;
  assert.ok(!w.disabled, "allow_window 终态 (cancel_window) 不 inert, 仍可点");
  assert.equal(w.behaviors[0].value.k, "cancel_window:chat:wr1");
}
{
  const els = flatten(renderLarkCard(askq));
  const form = els.find((e) => e.tag === "form")!;
  const sel = form.elements.find((e: J) => e.tag === "select_static");
  assert.ok(sel, "单选 → select_static");
  assert.equal(sel.name, "q", "表单项名 = 题目键");
  assert.deepEqual(sel.options.map((o: J) => o.value), ["0", "1", "__chat__", "__cli__"]);
  assert.equal(sel.options[0].text.content, "方案甲", "选项文案用完整 label");
  const submit = form.elements.find((e: J) => e.tag === "button");
  assert.equal(submit.form_action_type, "submit");
  assert.equal(submit.behaviors[0].value.k, "askq_submit:q1");
  assert.deepEqual(submit.behaviors[0].value.x, ["__chat__", "__cli__"], "互斥选项带进回传值");
  const md = els.filter((e) => e.tag === "markdown").map((e) => e.content).join("\n");
  assert.ok(md.includes("**题面**") && md.includes("**方案甲** — 快但糙"), "body + 选项 hint");
  assert.ok(flatten(renderLarkCard(askqMulti)).some((e) => e.tag === "multi_select_static"), "多选 → multi_select_static");
  assert.equal(flatten(renderLarkCard(hookReview)).find((e) => e.tag === "button" && e.form_action_type)!.text.content, "请选择", "submit.label 可当状态文案");
}
{
  const big: Card = { id: "big", title: "t", body: "字".repeat(60_000), quote: { text: "x".repeat(60_000) } };
  assert.ok(bytes(larkCardJson(big)) < 30 * 1024, "超长正文被截到 30KB 内");
  assert.ok(clipBytes("字字字字", 7).endsWith("…(+2)"));
  assert.equal(renderLarkCard({ id: "e", title: "t" }).body && (renderLarkCard({ id: "e", title: "t" }) as J).body.elements.length, 1, "纯标题卡也有合法 body");
}
ok("renderLarkCard: 审批 / 已决 / 窗口终态 / askq 单多选 + 互斥 / plan / confirm / ask / tool-detail / hook 审查 / 终态 / 纯展示 / 超长截断");

// ── 3. 入站归一化 (官方事件样例) ─────────────────────────────────────
const line = (over: Parameters<typeof messageEventFixture>[0] = {}, ctx = { botOpenId: BOT_OPEN_ID }): HumanLine | undefined =>
  humanLineOf(asMessageEvent(messageEventFixture(over)), ctx, 42);
{
  const l = line()!;
  assert.equal(l.transport, "feishu");
  assert.deepEqual(l.addr, { kind: "group", chat: "oc_1" });
  assert.equal(l.isDm, false);
  assert.equal(l.text, "hello", "@机器人 占位被剔除");
  assert.equal(l.mentionsBot, true);
  assert.deepEqual(l.mentionsOthers, []);
  assert.equal(l.sender.id, "feishu:ou_alice");
  assert.equal(l.msgId, "om_5ce6d572455d361153b7cb51da133945");
  assert.equal(l.at, 1609073151345);
  assert.deepEqual(l.replyTo, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(l.handle)), l.handle, "handle 可 JSON 往返");
  ok("入站: 官方示例 (群, @机器人)");
}
{
  const l = line({ message: { content: JSON.stringify({ text: "@_user_1 @_user_2 看下这个 @_all" }), mentions: [
    { key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "corps" }, { key: "@_user_2", id: { open_id: "ou_bob" }, name: "Bob" },
  ] } })!;
  assert.equal(l.text, "@Bob 看下这个 @所有人");
  assert.equal(l.mentionsBot, true);
  assert.deepEqual(l.mentionsOthers, ["feishu:ou_bob"]);
  const other = line({ message: { content: JSON.stringify({ text: "@_user_1 hi" }), mentions: [{ key: "@_user_1", id: { open_id: "ou_bob" }, name: "Bob" }] } })!;
  assert.equal(other.mentionsBot, false, "只 @ 了别人");
  assert.equal(line({ message: { content: JSON.stringify({ text: "x" }), mentions: [] } })!.mentionsBot, false);
  const byName = humanLineOf(asMessageEvent(messageEventFixture({ message: { content: JSON.stringify({ text: "@_user_1 hi" }) } })), { botName: "corps" })!;
  assert.equal(byName.mentionsBot, true, "没取到 bot open_id 时退回 botName");
  ok("入站: mentions → mentionsBot / mentionsOthers, 占位替换");
}
{
  const dm = line({ message: { chat_type: "p2p", chat_id: "oc_p2p", content: JSON.stringify({ text: "你好" }), mentions: [] } })!;
  assert.deepEqual(dm.addr, { kind: "direct", chat: "ou_alice" }, "单聊地址 = 发言人 open_id");
  assert.equal(dm.isDm, true);
  assert.equal(dm.mentionsBot, true, "单聊每句都是对机器人说的");
  assert.equal(roomOf(dm.addr), "feishu:user:ou_alice");
  ok("入站: 单聊 p2p");
}
{
  const th = line({ message: { thread_id: "omt_d4be107c616", root_id: "om_root1", parent_id: "om_root1" } })!;
  assert.deepEqual(th.addr, { kind: "thread", container: "oc_1", root: "om_root1" });
  assert.deepEqual(th.replyTo, { id: "om_root1" });
  assert.equal(roomOf(th.addr), "feishu:thread:oc_1/om_root1");
  const first = line({ message: { thread_id: "omt_new", message_id: "om_first" } })!;
  assert.deepEqual(first.addr, { kind: "thread", container: "oc_1", root: "om_first" }, "话题第一条没有 root_id → 根就是它自己");
  // 话题群 (chat_type=topic_group): 每条都属于某个话题, 哪怕事件没带 thread_id
  const tg = line({ message: { chat_type: "topic_group", message_id: "om_t1" } })!;
  assert.deepEqual(tg.addr, { kind: "thread", container: "oc_1", root: "om_t1" }, "话题群里没带 thread_id 的第一条 = 新话题, 根是它自己");
  assert.deepEqual(line({ message: { chat_type: "topic_group", root_id: "om_t1", message_id: "om_t2", thread_id: "omt_1" } })!.addr, { kind: "thread", container: "oc_1", root: "om_t1" });
  assert.equal(line({ message: { chat_type: "group", message_id: "om_g1" } })!.addr.kind, "group", "普通群没有 thread_id 仍是群消息");
  const quoted = line({ message: { root_id: "om_a", parent_id: "om_b" } })!;
  assert.equal(quoted.addr.kind, "group", "只是引用回复 (没有 thread_id) 不开话题");
  assert.deepEqual(quoted.replyTo, { id: "om_b" });
  ok("入站: 话题 / 引用回复 (root_id / parent_id / thread_id)");
}
{
  const post = line({ message: { message_type: "post", mentions: [{ key: "@_user_1", id: { open_id: BOT_OPEN_ID }, name: "corps" }], content: JSON.stringify({
    title: "标题",
    content: [
      [{ tag: "at", user_id: "@_user_1" }, { tag: "text", text: " 第一行 ", style: ["bold"] }, { tag: "a", text: "链接", href: "https://x.y" }],
      [{ tag: "img", image_key: "img_v2_1" }],
      [{ tag: "code_block", language: "GO", text: "func main() {}" }],
      [{ tag: "media", file_key: "file_v2_9", image_key: "img_cover" }],
      [{ tag: "hr" }],
    ],
  }) } })!;
  assert.ok(post.text.includes("**标题**") && post.text.includes("[链接](https://x.y)") && post.text.includes("```go\nfunc main() {}\n```") && post.text.includes("---"));
  assert.ok(!post.text.includes("@_user_1"), "post 里的 @ 占位也被处理");
  assert.deepEqual(post.files.map((f) => [f.kind, f.ref]), [["image", "om_5ce6d572455d361153b7cb51da133945/img_v2_1"], ["video", "om_5ce6d572455d361153b7cb51da133945/file_v2_9"]]);
  const loc = line({ message: { message_type: "post", mentions: [], content: JSON.stringify({ zh_cn: { title: "", content: [[{ tag: "text", text: "按语言包一层" }]] } }) } })!;
  assert.equal(loc.text, "按语言包一层");
  ok("入站: post 富文本 (含按语言包嵌套)");
}
{
  const img = line({ message: { message_type: "image", mentions: [], content: JSON.stringify({ image_key: "img_v2_abc" }) } })!;
  assert.deepEqual(img.files, [{ kind: "image", ref: "om_5ce6d572455d361153b7cb51da133945/img_v2_abc", data: { type: "image" } }]);
  assert.equal(img.text, "");
  const file = line({ message: { message_type: "file", mentions: [], content: JSON.stringify({ file_key: "file_v2_x", file_name: "报告.pdf" }) } })!;
  assert.deepEqual(file.files, [{ kind: "file", ref: "om_5ce6d572455d361153b7cb51da133945/file_v2_x", data: { type: "file" }, name: "报告.pdf" }]);
  const audio = line({ message: { message_type: "audio", mentions: [], content: JSON.stringify({ file_key: "file_v2_a", duration: 3000 }) } })!;
  assert.equal(audio.files[0]!.kind, "voice");
  assert.equal((audio.files[0]!.data as J).type, "file", "音频走 type=file 下载");
  const stk = line({ message: { message_type: "sticker", mentions: [], content: JSON.stringify({ file_key: "x" }) } })!;
  assert.ok(stk.text.includes("sticker") && stk.files.length === 0, "不认识的类型给占位文本, 不悄悄丢");
  assert.equal(line({ sender: { sender_type: "bot" } }), undefined, "机器人发的不进 room");
  assert.equal(line({ sender: { sender_id: {} } }), undefined);
  ok("入站: image / file / audio / 未知类型 / bot 发言者");
}

// ── 4. 点击回调 → CardAction ─────────────────────────────────────────
{
  const v = { wz: 1, c: "req1", k: "req1|allow" };
  const a = actionOfCallback(asCardEvent(cardEventFixture({ value: v })), 7)!;
  assert.equal(a.transport, "feishu");
  assert.equal(a.card, "req1");
  assert.equal(a.key, "req1|allow");
  assert.deepEqual(a.selections, []);
  assert.equal(a.actor, "feishu:ou_alice");
  assert.equal(a.at, 1603977298000, "微秒 → 毫秒");
  assert.deepEqual(a.handle, { transport: "feishu", data: { cardId: "req1", clickId: "f7984f25108f8137722bb63c00000001", messageId: "om_574d639e4a44e4dd646eaf628e200000", chatId: "oc_1" } });
  assert.deepEqual(JSON.parse(JSON.stringify(a.handle)), a.handle);
  assert.equal(actionOfCallback(asCardEvent(cardEventFixture({ value: JSON.stringify(v) })), 7)!.key, "req1|allow", "value 是字符串化的 JSON 也认");
  assert.equal(actionOfCallback(asCardEvent(cardEventFixture({ value: { key: "value" } })), 7), undefined, "不是 corps 的卡");
  assert.equal(actionOfCallback(asCardEvent(cardEventFixture({ value: undefined })), 7), undefined);
  assert.equal(actionOfCallback(asCardEvent(cardEventFixture({ value: v, createTime: "1700000000123" })), 7)!.at, 1700000000123, "毫秒时间戳原样");
  assert.equal(actionOfCallback(asCardEvent(cardEventFixture({ value: v, createTime: "" })), 7)!.at, 7, "取不到用 now");

  const single = actionOfCallback(asCardEvent(cardEventFixture({ value: { wz: 1, c: "q1", k: "askq_submit:q1", x: ["__chat__"] }, form_value: { q: "1" } })), 7)!;
  assert.equal(single.key, "askq_submit:q1");
  assert.deepEqual(single.selections, [{ question: "q", ids: ["1"] }]);
  assert.deepEqual(pickedIds(single), ["1"]);
  const multi = actionOfCallback(asCardEvent(cardEventFixture({ value: { wz: 1, c: "q2", k: "askq_submit:q2", x: ["__chat__", "__cli__"] }, form_value: { q: ["0", "1"] } })), 7)!;
  assert.deepEqual(pickedIds(multi, "q"), ["0", "1"]);
  const excl = actionOfCallback(asCardEvent(cardEventFixture({ value: { wz: 1, c: "q2", k: "askq_submit:q2", x: ["__chat__", "__cli__"] }, form_value: { q: ["0", "__cli__", "1"] } })), 7)!;
  assert.deepEqual(pickedIds(excl), ["__cli__"], "选了互斥项 → 只保留它");
  const empty = actionOfCallback(asCardEvent(cardEventFixture({ value: { wz: 1, c: "q2", k: "s" }, form_value: { q: [] } })), 7)!;
  assert.deepEqual(empty.selections, [{ question: "q", ids: [] }]);

  const menu = actionOfCallback(asCardEvent(cardEventFixture({ value: { wz: 1, c: "req1", k: "" }, tag: "overflow", option: "expand|req1" })), 7)!;
  assert.equal(menu.key, "expand|req1", "折叠按钮组: key = action.option");
  assert.equal(actionOfCallback(asCardEvent(cardEventFixture({ value: { wz: 1, c: "req1", k: "" }, tag: "overflow" })), 7), undefined, "没选项 = 无动作");
  ok("点击回调: 按钮 / 单选 / 多选 / 互斥 / 折叠菜单 / 非本系统卡 / 时间戳归一");
}

// ── 5. 适配器行为 ────────────────────────────────────────────────────
const mk = (over: Partial<Parameters<typeof createFeishuTransport>[0]> = {}) => {
  const fake = createFakeLark();
  const t = createFeishuTransport({ cfg: CFG, log, client: fake.client, inboxDir: "/tmp/fx-inbox", now: () => 5, ...over });
  const lines: HumanLine[] = [];
  const actions: CardAction[] = [];
  const life: string[] = [];
  const sink: InboundSink = { message: (l) => lines.push(l), action: (a) => actions.push(a), lifecycle: (e) => life.push(e.state) };
  return { fake, t, lines, actions, life, sink };
};
const parse = (s: { content: string }): J => JSON.parse(s.content);
{
  // 出站路径
  const { fake, t, sink } = mk();
  await t.start(sink);
  const g = { kind: "group", chat: "oc_1" } as const;
  await t.send(g, { md: "群里一句" });
  assert.deepEqual([fake.sent[0]!.how, fake.sent[0]!.to, fake.sent[0]!.msgType], ["create", { type: "chat_id", id: "oc_1" }, "post"]);
  await t.send({ kind: "direct", chat: "ou_alice" }, { md: "单聊" });
  assert.deepEqual(fake.sent[1]!.to, { type: "open_id", id: "ou_alice" });
  await t.send({ kind: "thread", container: "oc_1", root: "om_root" }, { md: "话题里" });
  assert.deepEqual([fake.sent[2]!.how, fake.sent[2]!.replyTo, fake.sent[2]!.inThread], ["reply", "om_root", true], "话题 = 回复根帖 + reply_in_thread");
  await t.send(g, { md: "回这条", quote: { id: "om_x" } });
  assert.deepEqual([fake.sent[3]!.how, fake.sent[3]!.replyTo, fake.sent[3]!.inThread], ["reply", "om_x", false], "真 id 引用 = 回复那条");
  await t.send({ kind: "thread", container: "oc_1", root: "om_root" }, { md: "话题里引用", quote: { id: "om_in_thread" } });
  assert.deepEqual([fake.sent[4]!.replyTo, fake.sent[4]!.inThread], ["om_in_thread", true]);
  await t.send(g, { md: "正文", quote: { text: "被引的\n两行" } });
  assert.equal(parse(fake.sent[5]!).zh_cn.content[0][0].text, "> 被引的\n> 两行\n\n正文", "只有引文本 = md 引用块");
  const multi = await t.send(g, { md: Array.from({ length: 5 }, () => "字".repeat(4000)).join("\n") });
  assert.ok(multi.ok && multi.msgIds!.length >= 2 && multi.msgId === multi.msgIds![0], "分块: msgId = 第一条, msgIds = 全部");
  assert.deepEqual(await t.send(g, { md: "  \n " }), { ok: false, reason: "empty message", retryable: false });
  ok("send: create / 单聊 open_id / 话题回复 / 真 id 引用 / 文本引用 / 分块 / 空消息");
}
{
  // 附件: upload-then-send
  const { fake, t, sink } = mk();
  await t.start(sink);
  const g = { kind: "group", chat: "oc_1" } as const;
  const r = await t.send(g, { md: "看附件", files: [
    { path: "/a/p.png", kind: "image", name: "p.png", caption: "图注" },
    { path: "/a/huge.png", kind: "image", name: "huge.png" },
    { path: "/a/r.pdf", kind: "file", name: "r.pdf" },
    { path: "/a/v.opus", kind: "voice", name: "v.opus" },
    { path: "/a/v.mp3", kind: "voice", name: "v.mp3" },
    { path: "/a/c.mp4", kind: "video", name: "c.mp4" },
    { path: "/a/d.zip", kind: "file", name: "d.zip" },
  ] });
  assert.equal(r.ok, true);
  assert.deepEqual(fake.sent.map((s) => s.msgType), ["post", "image", "post", "file", "file", "audio", "file", "media", "file"]);
  assert.deepEqual(parse(fake.sent[1]!), { image_key: "img_1" });
  assert.deepEqual(fake.uploads.filter((u) => u.kind === "file").map((u) => u.fileType), ["stream", "pdf", "opus", "stream", "mp4", "stream"], "超大图退成文件; 按扩展名选 file_type; 非 opus 语音当文件");
  assert.equal(parse(fake.sent[2]!).zh_cn.content[0][0].text, "图注", "caption 跟在附件后");
  fake.breakNext(false);
  const bad = await t.send(g, { md: "x" });
  assert.deepEqual([bad.ok, bad.retryable], [false, false], "无权限类错误不可重试");
  fake.breakNext(true);
  assert.equal((await t.send(g, { md: "x" })).retryable, true, "限频可重试");
  ok("send: 附件 upload-then-send / 退化 / 失败分类");
}
{
  // createThread / sendCard / updateCard
  const { fake, t, sink } = mk();
  await t.start(sink);
  const th = await t.createThread!("oc_1", { md: "新话题" });
  assert.ok(th.ok && th.root === th.msgId && fake.sent[0]!.how === "create", "开帖 = 群里发顶层消息, 根 = 它的 message_id");
  const cr = await t.sendCard({ kind: "group", chat: "oc_1" }, approval);
  assert.equal(fake.sent[1]!.msgType, "interactive");
  assert.equal(parse(fake.sent[1]!).header.template, "red");
  const tc = await t.sendCard({ kind: "thread", container: "oc_1", root: "om_r" }, plan);
  assert.deepEqual([fake.sent[2]!.how, fake.sent[2]!.inThread], ["reply", true], "话题里的卡回复根帖");
  assert.equal(await t.updateCard({ transport: "feishu", card: "req1", addr: { kind: "group", chat: "oc_1" }, msgId: cr.msgId }, resolved), true);
  assert.equal(fake.patches.at(-1)!.id, cr.msgId);
  assert.equal(parse(fake.patches.at(-1)!).header.template, "grey", "整张新卡替换 (卡型可变)");
  assert.equal(await t.updateCard({ transport: "feishu", card: "plan1", addr: { kind: "group", chat: "oc_1" } }, resolved), true, "只给 card id 也能靠记下的 msgId 改");
  assert.equal(fake.patches.at(-1)!.id, tc.msgId);
  assert.equal(await t.updateCard({ transport: "feishu", card: "nope", addr: { kind: "group", chat: "oc_1" } }, resolved), false, "不认识的卡 = false");
  fake.expirePatches();
  assert.equal(await t.updateCard({ transport: "feishu", card: "req1", addr: { kind: "group", chat: "oc_1" }, msgId: cr.msgId }, resolved), false, "超 14 天 = false, 不抛");
  assert.equal(FEISHU_CAPS.cardUpdateWindowMs, 14 * 24 * 3600 * 1000);
  ok("createThread / sendCard (群 · 话题) / updateCard (消息 id · 记忆 · 超窗)");
}
{
  // 入站去重 / 点击补 addr / 生命周期
  const { fake, t, lines, actions, life, sink } = mk();
  await t.start(sink);
  assert.deepEqual(life, ["up"]);
  assert.equal(t.status().up, true);
  assert.equal((t.status().detail as J).botOpenId, BOT_OPEN_ID, "启动取到 bot 自己的 open_id");
  const h = fake.handlers()!;
  h.message(asMessageEvent(messageEventFixture()));
  h.message(asMessageEvent(messageEventFixture({ eventId: "another-event-id" }))); // 同 message_id 重推: 按 message_id 去重
  assert.equal(lines.length, 1);
  const cr = await t.sendCard({ kind: "thread", container: "oc_1", root: "om_r" }, askUser);
  const click = cardEventFixture({ value: { wz: 1, c: "ASK1", k: "ASK|ASK1|a" }, messageId: cr.msgId });
  h.card(asCardEvent(click));
  h.card(asCardEvent(click)); // 同 event_id 重推
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0]!.addr, { kind: "thread", container: "oc_1", root: "om_r" }, "点击带回卡所在地址");
  h.card(asCardEvent(cardEventFixture({ eventId: "other", value: { x: 1 } })));
  assert.equal(actions.length, 1, "别人的卡不进 sink");
  h.lifecycle("down", "reconnecting");
  assert.equal(t.status().up, false);
  assert.equal(t.reachable("feishu:chat:oc_1"), false, "掉线 = 不可达");
  h.lifecycle("up");
  assert.equal(t.reachable("feishu:chat:oc_1"), true);
  assert.equal(t.reachable("chat:wrABC"), false);
  await t.stop();
  assert.equal(fake.closed(), true);
  assert.equal(t.status().up, false);
  ok("入站去重 (message_id / event_id) / 点击补 addr / 掉线重连状态 / stop");
}
{
  // 占位气泡
  const { fake, t, lines, sink } = mk();
  await t.start(sink);
  fake.handlers()!.message(asMessageEvent(messageEventFixture({ message: { thread_id: "omt_1", root_id: "om_root1" } })));
  const h0 = lines[0]!.handle!;
  const h1 = (await t.placeholder!.open(h0))!;
  assert.ok(h1, "开占位");
  assert.equal(fake.sent.at(-1)!.msgType, "interactive");
  assert.deepEqual([fake.sent.at(-1)!.replyTo, fake.sent.at(-1)!.inThread], [lines[0]!.msgId, true], "话题里回复入站那条");
  assert.deepEqual(JSON.parse(JSON.stringify(h1)), h1);
  assert.equal(await t.placeholder!.cover(h1, "答复 **正文**"), true);
  assert.ok(parse(fake.patches.at(-1)!).body.elements[0].content.includes("答复 **正文**"));
  const longAnswer = Array.from({ length: 6 }, () => "字".repeat(3000)).join("\n");
  const nBefore = fake.sent.length;
  assert.equal(await t.placeholder!.cover(h1, longAnswer), true);
  assert.ok(fake.sent.length > nBefore, "超长答复: 第一块盖占位, 余下的往后发");
  await t.placeholder!.close(h1);
  assert.deepEqual(fake.removed, [(h1.data as J).placeholder], "到点收掉占位气泡");
  await t.placeholder!.close(h0); // 没开过占位的句柄: 不抛不动作
  assert.equal(fake.removed.length, 1);
  assert.equal(await t.placeholder!.cover(h0, "x"), false, "没有占位可盖 = false");
  assert.equal(await t.placeholder!.open({ transport: "feishu", data: {} }), undefined, "句柄缺地址 = 开不了");
  ok("占位: 先发卡再 patch / 超长答复 / close 撤回");
}
{
  // 占位气泡: open 首帧 + update 非终态刷新
  const { fake, t, lines, sink } = mk();
  await t.start(sink);
  fake.handlers()!.message(asMessageEvent(messageEventFixture({})));
  const h0 = lines[0]!.handle!;
  const text = (m: { content: string }): string => parse(m).body.elements[0].content;
  await t.placeholder!.open(h0);
  assert.ok(text(fake.sent.at(-1)!).includes("处理中"), "没给 md = 「处理中」");
  const h1 = (await t.placeholder!.open(h0, "[详情](https://x/d?t=1) **…**"))!;
  assert.ok(text(fake.sent.at(-1)!).includes("[详情](https://x/d?t=1)"), "给了 md = 首帧是它 (链接头不丢)");
  assert.ok(!text(fake.sent.at(-1)!).includes("处理中"));
  const nPatch = fake.patches.length;
  assert.equal(await t.placeholder!.update!(h1, "读文件 a.ts…"), true);
  assert.equal(fake.patches.length, nPatch + 1, "update = 对占位消息 PATCH 一次");
  assert.ok(text(fake.patches.at(-1)!).includes("读文件 a.ts…"));
  assert.equal(await t.placeholder!.update!(h1, "跑测试…"), true, "可反复刷新");
  assert.equal(await t.placeholder!.update!(h1, ""), true, "空串不打断 (卡片不收空 markdown)");
  assert.equal(await t.placeholder!.update!(h0, "x"), false, "没开过占位的句柄 = false, 不 PATCH");
  assert.equal(fake.patches.length, nPatch + 3);
  assert.equal(await t.placeholder!.cover(h1, "终稿"), true, "update 之后照常 cover 收口");
  fake.expirePatches();
  assert.equal(await t.placeholder!.update!(h1, "x"), false, "接口拒绝 (超 14 天) = false, 不抛");
  ok("占位: open 首帧 / update 非终态刷新 / 无占位 · 被拒 = false");
}
{
  // 启动失败 / 下载 / 历史 / 名字
  const bad = mk();
  bad.fake.failBotInfo(false);
  await assert.rejects(() => bad.t.start(bad.sink), /bot info failed/, "凭据错 → start 抛, registry 记成 fatal");
  const flaky = mk();
  flaky.fake.failBotInfo(true);
  await flaky.t.start(flaky.sink);
  assert.equal(flaky.t.status().up, true, "只是网络抖动: 带着 botName 兜底启动");
  assert.equal((flaky.t.status().detail as J).botOpenId, undefined);
  const { fake, t, sink } = mk({ cfg: { ...CFG, botName: "corps" } });
  await t.start(sink);
  const d = await t.download({ kind: "image", ref: "om_1/img_v2_1", data: { type: "image" }, name: "a b/c.png" });
  assert.ok(d.ok && d.path.startsWith("/tmp/fx-inbox/om_1_") && !d.path.includes("a b"), "落到 inboxDir, 文件名被清洗");
  assert.equal((await t.download({ kind: "file", ref: "no-slash" })).ok, false);
  fake.history.push(
    { message_id: "om_h1", msg_type: "text", create_time: "1700000000000", sender: { id: "ou_alice", sender_type: "user" }, body: { content: JSON.stringify({ text: "早上好" }) } },
    { message_id: "om_h2", msg_type: "text", create_time: "1700000060000", sender: { id: "cli_x", sender_type: "app" }, body: { content: JSON.stringify({ text: "收到" }) } },
    { message_id: "om_h3", msg_type: "image", create_time: "1700000120000", sender: { id: "ou_alice", sender_type: "user" }, body: { content: JSON.stringify({ image_key: "k" }) } },
    { message_id: "om_h4", msg_type: "text", deleted: true, body: { content: "{}" } },
  );
  const hist = await t.history!("oc_1", {});
  assert.equal(hist.split("\n").length, 3, "已删除的不进历史");
  assert.ok(hist.includes("ou_alice: 早上好") && hist.includes("bot: 收到") && hist.includes("[image]"));
  assert.equal((await t.history!("oc_1", { query: "收到" })).split("\n").length, 1, "query 过滤");
  assert.equal((await t.history!("oc_1", { limit: 1 })).split("\n").length, 1);
  assert.equal(renderHistory([], {}), "");
  // 话题 room 的历史走 container_id_type=thread (thread_id 先从事件里记, 没见过的问一次 API); 容器 / 群走 chat
  fake.listCalls.length = 0;
  await t.history!("feishu:chat:oc_1", {});
  assert.deepEqual(fake.listCalls.at(-1)!.container, { type: "chat", id: "oc_1" });
  fake.handlers()!.message(asMessageEvent(messageEventFixture({ message: { chat_id: "oc_1", message_id: "om_in1", root_id: "om_root9", thread_id: "omt_9" } })));
  await t.history!("feishu:thread:oc_1/om_root9", {});
  assert.deepEqual(fake.listCalls.at(-1)!.container, { type: "thread", id: "omt_9" }, "事件里见过的话题: 不必再问 API");
  fake.threads["om_old"] = "omt_old";
  await t.history!("feishu:thread:oc_1/om_old", {});
  assert.deepEqual(fake.listCalls.at(-1)!.container, { type: "thread", id: "omt_old" }, "没见过的话题: threadOf 查 thread_id");
  await t.history!("oc_1/om_nothread", {});
  assert.deepEqual(fake.listCalls.at(-1)!.container, { type: "chat", id: "oc_1" }, "根消息不属于任何话题: 退成按群拉");
  fake.names["ou_alice"] = "爱丽丝";
  assert.equal(await t.resolveName!("feishu:ou_alice"), "爱丽丝");
  assert.equal(await t.resolveName!("feishu:ou_nobody"), undefined, "没通讯录权限 = undefined, 不抛");
  assert.throws(() => createFeishuTransport({ cfg: undefined, log }), /未配置/);
  ok("启动失败 / 下载 / 历史 / 名字解析");
}
{
  // 中立 Card 的降级工具对飞书也是可用的 (cards:"menu"/"none" 的传输才用, 这里只钉住 cardAck 对终态卡的口径)
  assert.equal(cardAck(resolved), "✅ 已允许");
  assert.equal(menuReplyToAction(approval, "1")?.key, "req1|deny");
}

{
  // 容器 (话题类群) 判定: 事件白送的 topic_group / chatInfo 的 chat_mode=topic 或 group_message_type=thread; 其余 (普通群 / 单聊 / 话题 room / 查不到) 都不是
  const { fake, t, sink } = mk();
  await t.start(sink);
  fake.chats["oc_topic"] = { chat_mode: "topic" };
  fake.chats["oc_threadmode"] = { chat_mode: "group", group_message_type: "thread" };
  fake.chats["oc_plain"] = { chat_mode: "group", group_message_type: "chat" };
  assert.equal(await t.isContainer!("feishu:chat:oc_topic"), true, "老式话题群 chat_mode=topic");
  assert.equal(await t.isContainer!("feishu:chat:oc_threadmode"), true, "话题模式的群 group_message_type=thread");
  assert.equal(await t.isContainer!("feishu:chat:oc_plain"), false);
  assert.equal(await t.isContainer!("feishu:chat:oc_nobody"), false, "查不到 = 否 (退回普通群发送)");
  assert.equal(await t.isContainer!("feishu:thread:oc_topic/om_r"), false, "话题 room 不是容器");
  assert.equal(await t.isContainer!("feishu:user:ou_a"), false);
  assert.equal(await t.isContainer!("chat:wr1"), false);
  const asked = fake.chatInfoCalls.length;
  await t.isContainer!("feishu:chat:oc_topic");
  await t.isContainer!("feishu:chat:oc_plain");
  assert.equal(fake.chatInfoCalls.length, asked, "判过的群不再问");
  fake.handlers()!.message(asMessageEvent(messageEventFixture({ message: { chat_type: "topic_group", chat_id: "oc_seen", message_id: "om_x1" } })));
  assert.equal(await t.isContainer!("feishu:chat:oc_seen"), true, "事件里见到 topic_group 就记下, 不必问 API");
  assert.ok(!fake.chatInfoCalls.includes("oc_seen"));
  // 在容器里开新话题: 发一条顶层消息, message_id 就是话题根
  const r = await t.createThread!("oc_topic", { md: "新话题" });
  assert.ok(r.ok && r.root, "createThread 拿回根消息 id");
  assert.equal(fake.sent.at(-1)!.how, "create");
  assert.equal(roomOf({ kind: "thread", container: "oc_topic", root: r.root! }), `feishu:thread:oc_topic/${r.root}`, "之后这个话题里的回话落到这个 room");
  ok("容器: isContainer (topic_group / chat_mode / group_message_type, 带缓存) + createThread 开新话题");
}

console.log("transport-feishu: all passed");
