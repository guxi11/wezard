// 企微 Transport 适配器 (daemon/transport/wecom/**), 本节点不接线 —— 只测适配器自己:
//   1. 契约: runTransportContract 跑企微适配器 (假 WSClient 记录调用)
//   2. 寻址: owns / addrOf / roomOf 覆盖旧 id (含 topic_id 带 `/` 的最长匹配), 与 room-kind 一致
//   3. 出站: 分块 / 引用 / 失败分类 / 频道帖子评论 / 帖子卡改投提问者单聊 / 占位气泡 / 改卡 5s 窗口
//   4. 卡片金标准: approval.ts / ask.ts 现有 builder 产出的 template_card ≡ renderTemplateCard(手写 Card)
//   5. 入站归一: text / image / mixed / file / video / voice / quote / @bot / create_time / 句柄 JSON 往返 / opk 配对
// 运行: npx tsx tests/transport-wecom.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema, type Config } from "../shared/config.js";
import { kindOf, transportOfRoomId } from "../shared/room-kind.js";
import type { HumanLine, InboundSink } from "../shared/transport.js";
import { createWecomTransport, type WecomDeps } from "../daemon/transport/wecom/index.js";
import { learnChannel, learnChannelPost } from "../daemon/channel-posts.js";
import { atBot } from "../daemon/inbound.js";
import { TOOL_DETAIL_PREFIX, hookReviewCard, hookReviewProgressCard, toolDetailCard } from "../daemon/mirror-bridge.js";
import { FakeWecomClient } from "./support/fake-wecom-client.js";
import { runTransportContract, type ContractRig } from "./support/transport-contract.js";

const log = pino({ level: "silent" });
export const mkCfg = (over: Record<string, unknown> = {}): Config =>
  ConfigSchema.parse({ bot: { botId: "aibTEST", secret: "s" }, daemon: { stateDir: join(mkdtempSync(join(tmpdir(), "wecom-tx-")), "state") }, ...over });

let seq = 0;
const nextMsgId = (): string => `m${++seq}`;

const textFrame = (text: string, over: Record<string, unknown> = {}, chat: { group?: string; user?: string } = { group: "wrTEST", user: "alice" }): any => ({
  cmd: "aibot_msg_callback",
  headers: { req_id: `req-${nextMsgId()}` },
  body: { msgid: nextMsgId(), aibotid: "aibTEST", ...(chat.group ? { chatid: chat.group, chattype: "group" } : { chattype: "single" }), from: { userid: chat.user ?? "alice" }, msgtype: "text", text: { content: text }, ...over },
});

const clickFrame = (taskId: string, key: string, selected?: unknown, user = "alice"): any => ({
  cmd: "aibot_event_callback",
  headers: { req_id: `click-${nextMsgId()}` },
  body: { msgid: nextMsgId(), chattype: "single", from: { userid: user }, msgtype: "event",
    event: { eventtype: "template_card_event", template_card_event: { event_key: key, task_id: taskId, ...(selected ? { selected_items: selected } : {}) } } },
});

// ── 1. 契约 ──────────────────────────────────────────────────────────────
const makeRig = (): ContractRig & { client: FakeWecomClient } => {
  const client = new FakeWecomClient();
  client.replyBody = (cmd) => (cmd === "aibot_topic_send_post" ? { post_id: "P-new" } : { post_list: [] });
  const cfg = mkCfg();
  let skew = 0;
  const transport = createWecomTransport({ client: client.asClient(), cfg, log, now: () => Date.now() + skew });
  return {
    client,
    transport,
    rooms: { group: "chat:wrTEST", direct: "user:alice", thread: "topic:T1/P1" },
    foreign: ["dm:w000000000001|w000000000002", "adhoc:abcdef01", "feishu:chat:oc_1", "slack:thread:C1/1.2", "chat:wx_o9cq80"],
    badRef: { kind: "file", ref: "https://example.invalid/none", name: "gone.txt", data: { aeskey: "k" } },
    emitMessage: async (over = {}) => { client.emit("message", textFrame(over.text ?? "hello")); },
    emitClick: async (card, key, ids) => {
      // 选择卡走 XML→JSON 的双层包装 (真机形态), 按钮卡不带 selected_items。
      const sel = ids && card.choice ? { selected_item: [{ question_key: card.choice.name, option_ids: { option_id: ids } }] } : undefined;
      client.emit("event.template_card_event", clickFrame(card.id, key, sel));
    },
    outboxView: () => client.sent.map((s) => (s.body.msgtype === "template_card" ? { kind: "card" as const, text: s.body.template_card.main_title.title } : { kind: "text" as const, text: s.body.markdown?.content ?? "" })),
    breakSend: () => { client.failNext.push(new Error("boom")); },
    expireCardWindow: () => { skew += 10_000; },
  };
};
await runTransportContract("wecom", makeRig);

// ── 2. 寻址 ──────────────────────────────────────────────────────────────
{
  const cfg = mkCfg();
  const client = new FakeWecomClient();
  const t = createWecomTransport({ client: client.asClient(), cfg, log, channels: () => ["CiDry/juKc", "T1"] });
  const ROOMS: Array<[string, unknown]> = [
    ["chat:wrABC", { kind: "group", chat: "wrABC" }],
    ["chat:wrABC~bot", { kind: "group", chat: "wrABC~bot" }],
    ["chat:opkXYZ", { kind: "group", chat: "opkXYZ" }],
    ["user:alice", { kind: "direct", chat: "alice" }],
    ["topic:T1/P1", { kind: "thread", container: "T1", root: "P1" }],
    // topic_id 本身含 `/`: 按已知频道表取最长匹配, 不是按首个 `/` 拆 (否则 send_reply 被拒 682014)
    ["topic:CiDry/juKc/postA", { kind: "thread", container: "CiDry/juKc", root: "postA" }],
    ["topic:Unknown/P9", { kind: "thread", container: "Unknown", root: "P9" }],
    ["chat:wrABC#slot", { kind: "group", chat: "wrABC" }],
  ];
  for (const [room, addr] of ROOMS) {
    assert.deepEqual(t.addrOf(room), addr, `addrOf(${room})`);
    assert.equal(t.owns(room), true, `owns(${room})`);
    if (!room.includes("#")) assert.equal(t.roomOf(t.addrOf(room)!), room, `roomOf 互逆 ${room}`);
    assert.equal(transportOfRoomId(room.split("#")[0]!), "wecom");
    assert.equal(kindOf(room.split("#")[0]!), (addr as { kind: string }).kind, `kindOf 一致 ${room}`);
  }
  for (const room of ["chat:wx_o9cq80", "feishu:chat:oc_1", "slack:user:U1", "dm:a|b", "adhoc:abcdef01", "", "chat:", "topic:onlychannel", "weixin:x"]) {
    assert.equal(t.addrOf(room), undefined, `不认领 ${room}`);
    assert.equal(t.reachable(room), false, `不可达 ${room}`);
  }
  assert.equal(t.owns("me:alice"), true, "me: 归企微 (transportOfRoomId)");
  assert.equal(t.addrOf("me:alice"), undefined, "me: 不是可发的地址");
  console.log("  ✓ [wecom] 寻址: 旧 id 全覆盖 / topic_id 含 `/` 最长匹配 / 不认领微信与新传输");
}


// ── 3. 出站 ──────────────────────────────────────────────────────────────
{
  const cfg = mkCfg({ wrc: { mirror: { chunkBytes: 300 } } });
  const client = new FakeWecomClient();
  client.replyBody = (cmd) => (cmd === "aibot_topic_send_post" ? { data: { post_id: "P-new" } } : { post_list: [] });
  let clock = 1_000_000;
  const t = createWecomTransport({ client: client.asClient(), cfg, log, now: () => clock, channels: () => ["T1"] });
  assert.equal(t.caps.maxTextBytes, 300, "maxTextBytes 取 wrc.mirror.chunkBytes (热配置)");
  assert.deepEqual(t.caps.placeholder, { windowMs: 350_000 });
  assert.equal(t.caps.cardUpdateWindowMs, 5000);
  assert.equal(t.caps.replyToId, false);
  assert.equal(t.caps.media, "upload-then-send");
  const mirror = readFileSync(new URL("../daemon/mirror-bridge.ts", import.meta.url), "utf8");
  assert.match(mirror, /const HARD_TIMEOUT_MS = 350_000;/, "占位窗口与 mirror-bridge 的 HARD_TIMEOUT_MS 同值 (它变了这里要跟着变)");

  // 分块: 按字节、每块 ≤ 阈值; 引用以 blockquote 前缀并入第一块
  const para = Array.from({ length: 30 }, (_, i) => `第${i}段 ${"字".repeat(20)}`).join("\n\n");
  const r = await t.send({ kind: "group", chat: "wrG" }, { md: para, quote: { text: "上一句\n第二行" } });
  assert.equal(r.ok, true);
  const texts = client.sent.map((s) => s.body.markdown.content as string);
  assert.ok(texts.length > 1, "长文被分块");
  assert.ok(texts.every((x) => Buffer.byteLength(x) <= 300), "每块 ≤ chunkBytes");
  assert.ok(texts[0]!.startsWith("> 上一句\n> 第二行\n\n第0段"), "引用前缀在第一块");
  assert.ok(client.sent.every((s) => s.chat === "wrG"));
  client.sent.length = 0;

  // 失败分类: Error (超时 / 断线) 值得重试; 回执帧 {errcode} (被拒) 重试无用; 断线直接 retryable
  client.failNext.push(new Error("timeout"));
  assert.deepEqual(await t.send({ kind: "group", chat: "wrG" }, { md: "x" }), { ok: false, reason: "timeout", retryable: true });
  client.failNext.push({ errcode: 93006, errmsg: "invalid chatid" });
  const rej = await t.send({ kind: "group", chat: "wrG" }, { md: "x" });
  assert.equal(rej.ok, false); assert.equal(rej.retryable, false); assert.match(rej.reason!, /93006/);
  client.isConnected = false;
  assert.deepEqual(await t.send({ kind: "group", chat: "wrG" }, { md: "x" }), { ok: false, reason: "ws_disconnected", retryable: true });
  assert.equal(t.reachable("chat:wrG"), false, "断线 → 不可达");
  client.isConnected = true;
  assert.equal(t.reachable("chat:wrG"), true);

  // 频道帖子: 评论回根帖 (send_reply), 被拒回退发新帖; 不走 sendMessage
  client.replies.length = 0;
  assert.deepEqual(await t.send({ kind: "thread", container: "T1", root: "P1" }, { md: "评论" }), { ok: true });
  assert.deepEqual(client.replies.map((x) => [x.cmd, x.body.topic_id, x.body.post_id, x.body.content]), [["aibot_topic_send_reply", "T1", "P1", "评论"]]);
  assert.equal(client.sent.length, 0, "帖子出站不走群 sendMessage");
  client.replies.length = 0;
  client.replyBody = (cmd) => (cmd === "aibot_topic_send_reply" ? { errcode: 682014, errmsg: "bad post" } : { post_id: "P2" });
  assert.deepEqual(await t.send({ kind: "thread", container: "T1", root: "P1" }, { md: "回退" }), { ok: true });
  assert.deepEqual(client.replies.map((x) => x.cmd), ["aibot_topic_send_reply", "aibot_topic_send_post"], "评论被拒 → 回退发新帖");
  client.replyBody = () => ({ errcode: 1, errmsg: "no" });
  const both = await t.send({ kind: "thread", container: "T1", root: "P1" }, { md: "全拒" });
  assert.equal(both.ok, false, "评论与新帖都被拒 = 失败可见 (sendTopicPost 吞掉了, 这里不吞)");

  // createThread: 回包里认 post_id (多种形状); 拿不到 = 帖子已发出但不编造 root
  client.replyBody = () => ({ post: { post_id: "P-deep" } });
  assert.deepEqual(await t.createThread!("T1", { md: "新帖" }), { ok: true, root: "P-deep", msgId: "P-deep" });
  client.replyBody = () => ({});
  const noId = await t.createThread!("T1", { md: "新帖2" });
  assert.equal(noId.ok, true); assert.equal(noId.root, undefined); assert.match(noId.reason!, /post_id/);
  client.replyBody = () => ({ errcode: 5, errmsg: "denied" });
  assert.equal((await t.createThread!("T1", { md: "新帖3" })).ok, false);

  // 帖子里的卡改投提问者单聊 (今天 channel.ts 补丁的 lastAsker 规则): 显式 asker 优先; 没有提问者就原样 (sendCard 拒)
  const thread = { kind: "thread", container: "T1", root: "P1" } as const;
  assert.deepEqual(t.cardTarget!(thread, "bob"), { kind: "direct", chat: "bob" });
  assert.deepEqual(t.cardTarget!(thread), thread, "不认识提问者 → 原样");
  assert.deepEqual(t.cardTarget!({ kind: "group", chat: "wrG" }, "bob"), { kind: "group", chat: "wrG" }, "群里的卡不改投");
  const refused = await t.sendCard(thread, { id: "c1", title: "t", buttons: [{ key: "k", label: "l" }] });
  assert.deepEqual(refused, { ok: false, reason: "topic_card_no_target:T1/P1", retryable: false });
  assert.equal(client.sent.filter((s) => s.body.msgtype === "template_card").length, 0, "没送出去的卡绝不静默成功");

  // 占位气泡: open 开「…」流 → cover 整条覆盖 (带窗口) → 超窗 false; close 只收口; 频道帧不开流
  const inFrame = { cmd: "aibot_msg_callback", headers: { req_id: "r1" }, body: { msgid: "M1", chatid: "wrG", chattype: "group", from: { userid: "alice" }, msgtype: "text", text: { content: "hi" } } };
  const h0 = { transport: "wecom" as const, data: { frame: inFrame } };
  const h1 = await t.placeholder!.open(h0);
  assert.ok(h1); assert.deepEqual(client.streams.at(-1), { frame: inFrame, streamId: "M1", content: "…", finish: false });
  // open 的首帧文本 + 非终态 update (mirror-bridge 的 brief 气泡: ack 带详情链接头、途中刷进度)
  const h1b = await t.placeholder!.open(h0, "🧙 链接 …");
  assert.ok(h1b); assert.deepEqual(client.streams.at(-1), { frame: inFrame, streamId: "M1", content: "🧙 链接 …", finish: false });
  assert.equal(await t.placeholder!.update!(h1b!, "进度"), true);
  assert.deepEqual(client.streams.at(-1), { frame: inFrame, streamId: "M1", content: "进度", finish: false });
  assert.equal(await t.placeholder!.cover(h1!, "答案"), true);
  assert.deepEqual(client.streams.at(-1), { frame: inFrame, streamId: "M1", content: "答案", finish: true });
  await t.placeholder!.close(h1!);
  assert.equal(client.streams.at(-1)!.content, " ", "close 收口");
  clock += 351_000;
  const n = client.streams.length;
  assert.equal(await t.placeholder!.cover(h1!, "迟到"), false, "超窗 = false, 调用方退回普通发送");
  assert.equal(await t.placeholder!.update!(h1!, "迟到的进度"), false, "超窗 update 同样 false");
  await t.placeholder!.close(h1!);
  assert.equal(client.streams.length, n, "超窗不再碰流");
  client.failStream = true;
  assert.equal(await t.placeholder!.open(h0), undefined, "开流失败 = undefined 不抛");
  client.failStream = false;
  const chFrame = { ...inFrame, body: { ...inFrame.body, compat_info: { source: "channel" } } };
  assert.equal(await t.placeholder!.open({ transport: "wecom", data: { frame: chFrame } }), undefined, "频道帖子里不做 stream");
  assert.equal(await t.placeholder!.cover({ transport: "wecom", data: { frame: chFrame, streamId: "M1", expires: clock + 1000 } }, "x"), false);

  // 改卡: 点击句柄 5s 内 → updateTemplateCard (task_id 必须原样回传); 超窗 / CardRef / 别家句柄 → false
  const act = { transport: "wecom" as const, card: "task-9", key: "k", selections: [], actor: "alice", at: clock, handle: { transport: "wecom" as const, data: { frame: clickFrame("task-9", "k"), recvAt: clock } } };
  const newCard = { id: "other-id", title: "完成", buttons: [{ key: "noop:task-9", label: "✅", inert: true }] };
  assert.equal(await t.updateCard(act, newCard), true);
  assert.equal(client.updates.at(-1)!.card.task_id, "task-9", "改卡 task_id 取点击回调里的原值");
  assert.equal(client.updates.at(-1)!.frame.headers.req_id.startsWith("click-"), true);
  clock += 4_999; assert.equal(await t.updateCard(act, newCard), true, "5s 内");
  clock += 2; assert.equal(await t.updateCard(act, newCard), false, "超窗");
  assert.equal(await t.updateCard({ transport: "wecom", card: "task-9", addr: { kind: "group", chat: "wrG" } }, newCard), false, "CardRef 无点击帧 → false");
  assert.equal(await t.updateCard({ ...act, handle: { transport: "feishu", data: {} } }, newCard), false);

  // 前置 markdown: vote 卡 / body 卡先发一条 markdown, 失败不阻断卡片
  client.sent.length = 0;
  const vote = { id: "v1", title: "🤔 选", body: "**🤔 选哪个**", choice: { name: "q", multi: false, options: [{ id: "0", label: "甲方案", short: "A", hint: "快" }, { id: "1", label: "乙方案", short: "B" }, { id: "__cli__", label: "🖥️ 去 CLI", exclusive: true }], submit: { key: "s", label: "提交" } } };
  assert.deepEqual(await t.sendCard({ kind: "direct", chat: "alice" }, vote), { ok: true });
  assert.deepEqual(client.sent.map((s) => s.body.msgtype), ["markdown", "template_card"]);
  assert.equal(client.sent[0]!.body.markdown.content, "**🤔 选哪个**\n\n**A.** 甲方案 — 快\n**B.** 乙方案");
  client.sent.length = 0;
  client.failNext.push(new Error("prelude down"));
  assert.deepEqual(await t.sendCard({ kind: "direct", chat: "alice" }, vote), { ok: true }, "prelude 失败不阻断卡片");
  assert.deepEqual(client.sent.map((s) => s.body.msgtype), ["template_card"]);

  // 文件: 群 = 先文本再 aibotSendMedia (上传 + 主动推送), 失败 reason 带回
  client.sent.length = 0;
  const f = join(mkdtempSync(join(tmpdir(), "wecom-file-")), "a.txt");
  (await import("node:fs")).writeFileSync(f, "hello world");
  assert.deepEqual(await t.send({ kind: "group", chat: "wrG" }, { md: "附件", files: [{ path: f, kind: "file", name: "a.txt" }] }), { ok: true });
  assert.deepEqual(client.sent.map((s) => s.body.msgtype), ["markdown", "media"]);
  const bad = await t.send({ kind: "group", chat: "wrG" }, { md: "", files: [{ path: "/no/such/file.txt", kind: "file", name: "x" }] });
  assert.equal(bad.ok, false); assert.match(bad.reason!, /文件不存在/);
  console.log("  ✓ [wecom] 出站: 分块 / 引用 / 失败分类 / 帖子评论回退 / createThread / 改投提问者 / 占位气泡 / 改卡窗口 / 前置 markdown / 文件");
}

// ── 3b. 频道: lastAsker 改投 / 存档频道群走发帖 / 帖子配对的 inboundRoom ─────────────
{
  const cfg = mkCfg();
  const client = new FakeWecomClient();
  (client as any).wsManager = { handleFrame: () => undefined };
  const { installChannelEvents } = await import("../daemon/channel.js");
  installChannelEvents(client.asClient(), cfg, log, { ingest: () => undefined });
  const t = createWecomTransport({ client: client.asClient(), cfg, log, channels: () => ["TCH"] });
  // 频道里有人说话 → 记为提问者, 并把 topic_id 登记成已知频道
  (client as any).wsManager.handleFrame({ cmd: "aibot_topic_event_callback", body: { topic_id: "TCH", from: { userid: "carol" }, msgid: "e1", event: { eventtype: "other" } } });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(t.cardTarget!({ kind: "thread", container: "TCH", root: "P1" }), { kind: "direct", chat: "carol" }, "帖子卡 → 最近提问者单聊");
  assert.deepEqual(t.cardTarget!({ kind: "group", chat: "TCH" }), { kind: "direct", chat: "carol" }, "存档频道 room (chat:<topic_id>) 同规则");
  assert.deepEqual(t.cardTarget!({ kind: "thread", container: "TCH", root: "P1" }, "dave"), { kind: "direct", chat: "dave" }, "显式提问者优先");
  client.sent.length = 0; client.replies.length = 0;
  assert.deepEqual(await t.send({ kind: "group", chat: "TCH" }, { md: "频道公告" }), { ok: true });
  assert.deepEqual(client.replies.map((x) => x.cmd), ["aibot_topic_send_post"], "存档频道 room 的出站 = 发新帖, 不是群 sendMessage");
  assert.equal(client.sent.length, 0);
  assert.equal((await t.sendCard({ kind: "group", chat: "TCH" }, { id: "c", title: "t", buttons: [] })).ok, false, "频道里的卡必须先 cardTarget 改投");

  // opk 帖子配对: 原生频道帧 (compat_info.source=channel, chatid = 帖子自己的 opk 群) 配过对 → 落 topic room; 没配对 → 落 chat:<opk>
  const sink: HumanLine[] = [];
  await t.start({ message: (l) => { sink.push(l); }, action: () => undefined, lifecycle: () => undefined });
  client.emit("message", textFrame("频道里@你", { compat_info: { source: "channel" } }, { group: "opkAAA", user: "erin" }));
  const l1 = sink.at(-1)!;
  assert.equal(l1.mentionsBot, true, "频道原生帧 = 人 @ 了机器人");
  assert.equal(t.inboundRoom!(l1), undefined, "没配过对 → 交给 roomOf(addr) = chat:opkAAA");
  assert.equal(t.roomOf(l1.addr), "chat:opkAAA");
  learnChannelPost(cfg, "chat:opkAAA", "TCH", "POST1");
  assert.equal(t.inboundRoom!(l1), "topic:TCH/POST1", "配对后落新口径 topic room");
  const t2 = createWecomTransport({
    client: client.asClient(), cfg, log,
    topicFacts: { roomExists: (r) => r === "chat:opkAAA", roomKind: () => "topic-post" },
  });
  assert.equal(t2.inboundRoom!(l1), "chat:opkAAA", "存量帖子 room (kind=topic-post) 先于新口径: 对话不中途分家");
  client.emit("message", textFrame("普通群话", {}, { group: "wrG", user: "erin" }));
  assert.equal(t.inboundRoom!(sink.at(-1)!), undefined, "非频道帧不走配对钩子");
  await t.stop();
  assert.equal(learnChannel(cfg, "TCH"), false, "learnChannel 幂等 (已知频道)");
  console.log("  ✓ [wecom] 频道: lastAsker 改投 / 存档频道发帖 / opk 配对 inboundRoom (存量 room 优先)");
}

// ── 3c. 下载 ──────────────────────────────────────────────────────────────
{
  const inbox = join(mkdtempSync(join(tmpdir(), "wecom-inbox-")), "inbox");
  const cfg = mkCfg({ wrc: { mirror: { inboxDir: inbox } } });
  const client = new FakeWecomClient();
  const t = createWecomTransport({ client: client.asClient(), cfg, log });
  // 长连接加密媒体: downloadFile(url, aeskey) → 落 inbox (<msgid>_<序号>_<原名>), 路径给回
  client.downloads.set("https://u/a", { buffer: Buffer.from("PDFDATA"), filename: "报告.pdf" });
  const ok = await t.download({ kind: "file", ref: "https://u/a", data: { aeskey: "K", msgid: "M7", index: 2 } });
  assert.equal(ok.ok, true);
  if (ok.ok) { assert.equal(ok.path, join(inbox, "M7_2_报告.pdf")); assert.equal(readFileSync(ok.path, "utf8"), "PDFDATA"); }
  // 瞬时失败重试一次 (与 inbound.ts downloadToInbox 同策略); 两次都失败 = ok:false + reason, 不抛
  let tries = 0;
  client.downloadFile = async () => { tries++; if (tries === 1) throw new Error("flaky"); return { buffer: Buffer.from("x".repeat(8)), filename: "" }; };
  const retried = await t.download({ kind: "image", ref: "https://u/b", data: { msgid: "M8" } });
  assert.equal(retried.ok, true); assert.equal(tries, 2);
  if (retried.ok) assert.match(retried.path, /M8_0_media\.bin$/, "没给文件名 → 按魔数补扩展名");
  client.downloadFile = async () => { throw new Error("gone"); };
  assert.deepEqual(await t.download({ kind: "image", ref: "https://u/c" }), { ok: false, reason: "gone" });
  // 频道素材: 带 cookie 的普通 HTTPS GET (没有 aeskey); 本地路径 (channel.ts 已落 inbox) 原样认
  const { createServer } = await import("node:http");
  const srv = createServer((req, res) => { res.statusCode = req.headers.cookie === "sid=abc" ? 200 : 403; res.end(Buffer.from("IMGBYTES")); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const ch = await t.download({ kind: "image", ref: `http://127.0.0.1:${port}/x`, name: "p.png", data: { cookieName: "sid", cookieValue: "abc", msgid: "TP1" } });
  assert.equal(ch.ok, true); if (ch.ok) assert.equal(readFileSync(ch.path, "utf8"), "IMGBYTES");
  assert.equal((await t.download({ kind: "image", ref: `http://127.0.0.1:${port}/x`, data: { cookieName: "sid", cookieValue: "bad" } })).ok, false, "403 = 失败不抛");
  await new Promise<void>((r) => srv.close(() => r()));
  assert.deepEqual(await t.download({ kind: "file", ref: ok.ok ? ok.path : "" }), ok, "本地路径原样认");
  assert.deepEqual(await t.download({ kind: "file", ref: "/no/such/file" }), { ok: false, reason: "文件不存在: /no/such/file" });
  console.log("  ✓ [wecom] 下载: aeskey 解密落 inbox / 重试一次 / 频道 cookie GET / 本地路径 / 失败不抛");
}

// ── 4. 入站归一 ────────────────────────────────────────────────────────────
{
  const cfg = mkCfg({ wrc: { botNames: ["小助手"] } });
  const client = new FakeWecomClient();
  const t = createWecomTransport({ client: client.asClient(), cfg, log, now: () => 1_700_000_000_123 });
  const lines: HumanLine[] = []; const acts: any[] = []; const life: any[] = [];
  const sink: InboundSink = { message: (l) => { lines.push(l); }, action: (a) => { acts.push(a); }, lifecycle: (e) => { life.push(e); } };
  await t.start(sink);
  assert.deepEqual(life.map((e) => e.state), ["up"], "已连接时 start 即报 up");
  const emit = (f: any): HumanLine => { const n = lines.length; client.emit("message", f); assert.equal(lines.length, n + 1, "产出一行"); return lines.at(-1)!; };

  // text: 群里 @ 机器人 → 剥离 + mentionsBot; 秒级 create_time → 毫秒; sender / addr / handle
  const a = emit(textFrame("@小助手 你好", { create_time: 1_700_000_000 }));
  assert.equal(a.text, "你好"); assert.equal(a.mentionsBot, true); assert.deepEqual(a.mentionsOthers, []);
  assert.equal(a.at, 1_700_000_000_000, "秒 → 毫秒"); assert.equal(a.isDm, false);
  assert.deepEqual(a.addr, { kind: "group", chat: "wrTEST" }); assert.equal(a.sender.id, "alice");
  assert.deepEqual(JSON.parse(JSON.stringify(a.handle)), a.handle, "ReplyHandle.data = 序列化后的帧, JSON 往返相等");
  assert.equal((a.handle!.data as any).frame.body.msgid, a.msgId);
  const ms = emit(textFrame("hi", { create_time: 1_700_000_000_999 })); assert.equal(ms.at, 1_700_000_000_999, "毫秒原样");
  const nots = emit(textFrame("hi")); assert.equal(nots.at, 1_700_000_000_123, "缺 create_time → 收到的时刻");
  // 单聊: @ 是正文 (只有配置里写死的名字才剥), 地址是点击人的单聊
  const d = emit(textFrame("@src/foo.ts 看一下 @小助手", {}, { user: "alice" }));
  assert.equal(d.isDm, true); assert.deepEqual(d.addr, { kind: "direct", chat: "alice" });
  assert.equal(d.text, "@src/foo.ts 看一下", "单聊只剥配置里的机器人名, 路径 @ 是内容"); assert.equal(d.mentionsBot, true);
  // 群里 @ 了别人而没 @ 本机器人 → mentionsOthers (inbound 的 addressesOthersOnly 判据)
  const o = emit(textFrame("@张三 看下这个"));
  assert.deepEqual(o.mentionsOthers, ["张三"]); assert.equal(o.mentionsBot, false);
  assert.deepEqual(emit(textFrame(".fix @张三 看下")).mentionsOthers, [], "开头点了 .name = 显式寻址, 不算说给别人");
  assert.equal(emit(textFrame("@src/foo.ts 在哪")).mentionsBot, false, "路径形 @ 不当机器人名");
  assert.equal(emit(textFrame("@wezard 在吗")).mentionsBot, true, "内置名 wezard 恒认");
  // 与 inbound.ts 现行 atBot 对一组语料逐条一致 (inbound.ts 本节点不改, 这里钉住「抽出来的判定」没跑偏)
  const names = ["wezard", "小助手"];
  const CORPUS = ["@小助手 你好", "你好 @小助手", "@wezard /usage", "@bot 在吗", "@README.md 看下", "@src/a.ts 改一下", "没有艾特", "@张三 @小助手 一起", "@all 大家好", "邮件 a@b.com", "`@Override` 注解", "@小助手x"];
  for (const txt of CORPUS) {
    for (const chat of [{ group: "wrTEST", user: "alice" }, { user: "alice" }]) {
      const f = textFrame(txt, {}, chat);
      const l = emit(f);
      // 被 addressedElsewhere 丢弃的那类 (mentionsOthers 非空) 在今天根本走不到 atBot; 其余必须逐条一致
      if (!l.mentionsOthers.length) assert.equal(l.mentionsBot, atBot(names, f.body, txt), `atBot 一致: ${JSON.stringify(txt)} ${chat.group ? "群" : "单聊"}`);
      else assert.equal(l.mentionsBot, false);
    }
  }

  // quote: 文本 → replyTo.text; 频道帖子摘要 / 空引用不当引用
  const q = emit(textFrame("同意", { quote: { msgtype: "text", text: { content: "🧙 fix：要不要发版" } } }));
  assert.deepEqual(q.replyTo, { text: "🧙 fix：要不要发版" });
  assert.equal(emit(textFrame("a", { quote: { msgtype: "image", image: { url: "u" } } })).replyTo?.text, "[图片]");
  assert.equal(emit(textFrame("a", { quote: { msgtype: "text", text: { content: "频道：x\n发帖人：y\n帖子正文" } } })).replyTo, undefined, "频道帖子摘要不是被回复的那条");
  assert.equal(emit(textFrame("a", { compat_info: { source: "channel" }, quote: { msgtype: "text", text: { content: "x" } } })).replyTo, undefined);
  assert.equal(emit(textFrame("a", { quote: { msgtype: "voice", voice: { content: "  " } } })).replyTo, undefined);

  // image / mixed / file / video / voice
  const base = { msgid: "IMG1", chatid: "wrTEST", chattype: "group", from: { userid: "alice" } };
  const img = emit({ headers: { req_id: "r" }, body: { ...base, msgtype: "image", image: { url: "https://u/1", aeskey: "K1" } } });
  assert.equal(img.text, ""); assert.deepEqual(img.files, [{ kind: "image", ref: "https://u/1", data: { aeskey: "K1", msgid: "IMG1", index: 0 } }]);
  const mixed = emit({ headers: { req_id: "r" }, body: { ...base, msgid: "MIX1", msgtype: "mixed", mixed: { msg_item: [
    { msgtype: "text", text: { content: "@小助手 看图" } }, { msgtype: "image", image: { url: "https://u/a", aeskey: "A" } },
    { msgtype: "text", text: { content: "第二段" } }, { msgtype: "image", image: { url: "https://u/b", aeskey: "B" } }] } } });
  assert.equal(mixed.text, "看图\n第二段"); assert.equal(mixed.mentionsBot, true);
  assert.deepEqual(mixed.files.map((f) => [f.ref, (f.data as any).index]), [["https://u/a", 0], ["https://u/b", 1]]);
  const file = emit({ headers: { req_id: "r" }, body: { ...base, msgid: "F1", chattype: "single", chatid: undefined, msgtype: "file", file: { url: "https://u/f", aeskey: "F" } } });
  assert.equal(file.isDm, true); assert.deepEqual(file.files.map((f) => f.kind), ["file"]);
  assert.deepEqual(emit({ headers: { req_id: "r" }, body: { ...base, msgid: "V1", msgtype: "video", video: { url: "https://u/v" } } }).files, [{ kind: "video", ref: "https://u/v", data: { msgid: "V1", index: 0 } }]);
  const voice = emit({ headers: { req_id: "r" }, body: { ...base, msgid: "VO1", msgtype: "voice", voice: { content: "@小助手 帮我看下" } } });
  assert.equal(voice.text, "[语音转写] 帮我看下"); assert.equal(voice.mentionsBot, true);
  assert.equal(emit({ headers: { req_id: "r" }, body: { ...base, msgid: "VO2", msgtype: "voice", voice: { content: "" } } }).text, "[对方发来一段语音, 没有转写文本]");
  // 不是人话类的帧 (stream / event / 未知) 与缺 msgid / 缺发话人 → 不产出
  const n = lines.length;
  for (const b of [{ ...base, msgtype: "stream" }, { ...base, msgtype: "event" }, { ...base, msgtype: "location" }, { ...base, msgid: "", msgtype: "text", text: { content: "x" } }, { chatid: "g", chattype: "group", msgid: "z", msgtype: "text", text: { content: "x" } }]) {
    client.emit("message", { headers: { req_id: "r" }, body: b });
  }
  assert.equal(lines.length, n, "非人话帧不进 sink");

  // 点击: 双层包装 / 扁平 / 单项折成标量 / 两处 event_key; 缺 key 或 task_id 不产出
  const click = (te: unknown, top: Record<string, unknown> = {}): any => ({ headers: { req_id: "ck" }, body: { chattype: "single", from: { userid: "boss" }, create_time: 1_700_000_001, event: { eventtype: "template_card_event", template_card_event: te, ...top } } });
  const fire = (f: any): any => { const m = acts.length; client.emit("event.template_card_event", f); return acts.length > m ? acts.at(-1) : undefined; };
  const c1 = fire(click({ event_key: "ASKQ|r1|submit", task_id: "r1", selected_items: { selected_item: [{ question_key: "q", option_ids: { option_id: ["0", "2"] } }] } }));
  assert.deepEqual(c1.selections, [{ question: "q", ids: ["0", "2"] }]); assert.equal(c1.card, "r1"); assert.equal(c1.key, "ASKQ|r1|submit");
  assert.equal(c1.actor, "boss"); assert.equal(c1.at, 1_700_000_001_000); assert.deepEqual(c1.addr, { kind: "direct", chat: "boss" });
  assert.deepEqual(JSON.parse(JSON.stringify(c1.handle)), c1.handle, "点击句柄可落盘");
  assert.deepEqual(fire(click({ event_key: "k", task_id: "t", selected_items: [{ question_key: "q", option_ids: ["7"] }] })).selections, [{ question: "q", ids: ["7"] }], "SDK 声明的扁平形态");
  assert.deepEqual(fire(click({ event_key: "k", task_id: "t", selected_items: { selected_item: { question_key: "q", option_ids: { option_id: "9" } } } })).selections, [{ question: "q", ids: ["9"] }], "XML→JSON 单项折成标量");
  assert.deepEqual(fire(click({ event_key: "k", task_id: "t", selected_items: { selected_item: [{ question_key: "a", option_ids: { option_id: ["1"] } }, { question_key: "b", option_ids: { option_id: ["2"] } }] } })).selections, [{ question: "a", ids: ["1"] }, { question: "b", ids: ["2"] }], "多题分得清");
  assert.deepEqual(fire(click(undefined, { event_key: "k2", task_id: "t2" })).key, "k2", "event_key / task_id 在 event 顶层也认");
  assert.deepEqual(fire(click({ event_key: "k" })), undefined, "缺 task_id"); assert.deepEqual(fire(click({ task_id: "t" })), undefined, "缺 event_key");
  assert.deepEqual(fire(click({ event_key: "k", task_id: "t" })).selections, [], "按钮卡没有 selections");
  const gclick = fire({ headers: { req_id: "ck" }, body: { chattype: "group", chatid: "wrG", from: { userid: "boss" }, event: { template_card_event: { event_key: "k", task_id: "t" } } } });
  assert.deepEqual(gclick.addr, { kind: "group", chat: "wrG" });

  // 生命周期: authenticated → up / disconnected → down / 被踢 → kicked / 鉴权失败 → fatal / 重连耗尽 → fatal; 普通 error 不报
  life.length = 0;
  const { WSAuthFailureError, WSReconnectExhaustedError } = await import("@wecom/aibot-node-sdk");
  client.emit("authenticated"); client.emit("disconnected", "net down"); client.emit("event.disconnected_event");
  client.emit("error", new Error("misc")); client.emit("error", new WSAuthFailureError("bad secret") as any); client.emit("error", new WSReconnectExhaustedError("gave up") as any);
  assert.deepEqual(life.map((e) => e.state), ["up", "down", "kicked", "fatal", "fatal"]);
  assert.equal(life[1].reason, "net down");
  // sink 抛错不拖垮 SDK 的 emit; stop 后不再订阅
  const t3 = createWecomTransport({ client: client.asClient(), cfg, log });
  await t3.start({ message: () => { throw new Error("sink boom"); }, action: () => undefined, lifecycle: () => undefined });
  client.emit("message", textFrame("hi"));
  await t3.stop(); await t.stop();
  const m0 = lines.length; client.emit("message", textFrame("after stop")); assert.equal(lines.length, m0, "stop 后不再收");
  console.log("  ✓ [wecom] 入站: text/image/mixed/file/video/voice / quote / @bot (≡ inbound.atBot) / 秒毫秒 / 句柄往返 / 点击双层包装 / 生命周期");
}

// ── 5. 卡片金标准 ───────────────────────────────────────────────────────────
// 用 approval.ts / ask.ts 现有 builder 的**真实产物** (经假 client 驱动它们的真实流程抓下来: 发卡 → 点击 → 改卡 → 再点) 作参照,
// 每张卡手写对应的中立 Card, 断言 renderTemplateCard(Card) 与它逐字段相等 (按 JSON 线上形态比: undefined 字段不上线)。
// builder 大多是模块私有的 (只有 buildAskqCard / buildAskqMarkdown 导出), 所以走「驱动真实流程抓卡」而不是 import builder。
// (P2-cut-cards 之后 approval.ts / ask.ts 的 builder 直接产出中立 Card、发卡经适配器渲染: 这里的真实流程走的就是 CardPort → createWecomTransport,
//  所以本节的比对同时钉住「手写 Card 的渲染」与「线上真实发出的 template_card」逐字段一致 = 线上形态不变。)
// 文本值 (标题 / 命令 / 详情页 URL) 取自 builder 产物 —— 它们是数据; 结构 (哪个字段、key、style、tone、inert、前置 markdown) 全部手写。
{
  const { createServer } = await import("node:http");
  const { daemonRequest } = await import("../shared/daemon-client.js");
  const { installApprovalEventListener, makeApproveHandler, requestConfirm, buildAskqCard, buildAskqMarkdown } = await import("../daemon/approval.js");
  const { makeAskHandler } = await import("../daemon/ask.js");
  const { drainForReload } = await import("../daemon/pending.js");
  const { renderTemplateCard, cardPrelude } = await import("../daemon/transport/wecom/index.js");
  type Card = import("../shared/transport.js").Card;
  const J = (x: unknown): unknown => JSON.parse(JSON.stringify(x));
  const same = (card: Card, tpl: unknown, what: string, lim?: Parameters<typeof renderTemplateCard>[1]): void =>
    assert.deepEqual(J(renderTemplateCard(card, lim)), J(tpl), `金标准 ${what}`);

  const root = mkdtempSync(join(tmpdir(), "wecom-golden-"));
  const wait = async (f: () => boolean): Promise<void> => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(f(), "等待超时"); };
  const mkApproval = async (batch: number) => {
    const cfg = mkCfg({ defaultChat: "user:tester", approval: { mode: "all", matcher: ".*", batchCoalesceMs: batch, longPollSec: 30, fallbackOnError: "ask", askRules: ["Bash(echo askme*)"] } });
    const client = new FakeWecomClient();
    installApprovalEventListener(client.asClient(), log, cfg);
    const handler = makeApproveHandler({
      cfg, log, client: client.asClient(), getMirrorTarget: () => "user:tester#probe", sleep: async () => undefined,
      nativeModal: { hasPane: () => false, answer: async () => ({ ok: false }), cancel: async () => ({ ok: false }) } as never,
    });
    const server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://localhost"), {} as never); });
    const sock = join(root, `g${batch}.sock`);
    await new Promise<void>((r) => server.listen(sock, r));
    let n = 0;
    const approve = (body: Record<string, unknown>) => daemonRequest("POST", "/approve", { socketPath: sock, body: { session_id: `s${++n}`, cwd: "/home/u/proj", ...body }, timeoutMs: 20000 });
    const click = (key: string, task: string, sel?: unknown): void => {
      client.emit("event.template_card_event", { headers: { req_id: "ck" }, body: { from: { userid: "tester" }, event: { template_card_event: { event_key: key, task_id: task, ...(sel ? { selected_items: sel } : {}) } } } });
    };
    const reset = (): void => { client.sent.length = 0; client.updates.length = 0; };
    return { client, approve, click, reset, close: () => new Promise<void>((r) => server.close(() => r())) };
  };
  const cardOf = (c: FakeWecomClient, i = -1): any => c.sent.at(i)!.body.template_card;
  const A = await mkApproval(0);
  const from = { label: "🧙 .probe", tone: "normal" as const };
  const bt = (key: string, label: string, inert = false) => ({ key, label, ...(inert ? { inert: true } : {}) });

  // ① 待决审批卡 (4 键, 带「展开完整命令」菜单 + 详情页跳转) —— 终态: 已通过 / 总是 / 已拒绝 / 时间窗 (非 inert) / 已取消窗口 / 已处理再点
  let p = A.approve({ tool_name: "Write", tool_input: { file_path: "/home/u/proj/a.ts", content: "x\ny\n" } });
  await wait(() => A.client.sent.length > 0);
  let tpl = cardOf(A.client); let id: string = tpl.task_id; let url: string = tpl.jump_list[0].url;
  const fullMenu = { label: "更多", items: [{ key: `FULLCMD|${id}`, label: "📄 展开完整命令" }] };
  const writeBase = { id, from, title: "Write · proj/", quote: { text: "a.ts\n✏️ 写入 3 行\n+ x\n+ y\n+ ", url }, links: [{ label: "🔍 完整命令 · 详情", url }] };
  same({ ...writeBase, facts: [{ label: "审核", value: "Write 未在白名单" }], buttons: [bt(`${id}|deny`, "❌"), bt(`${id}|allow_window`, "⏱10h自动过"), bt(`${id}|allow_always`, "✅总是"), bt(`${id}|allow`, "✅")] }, tpl, "待决审批卡 (4 键)");
  A.click(`${id}|allow_window`, id); await p; await wait(() => A.client.updates.length > 0);
  // allow_window 终态: 那一个按钮点了会取消窗口 → 不是 inert, key = cancel_window:<chatKey>
  same({ ...writeBase, facts: [{ label: "审核", value: "Write 未在白名单" }], buttons: [bt("cancel_window:user:tester#probe", "10h会话内全过 · 点击取消")] }, A.client.updates.at(-1)!.card, "已决卡 allow_window (非 inert, 点了取消窗口)");
  A.click("cancel_window:user:tester#probe", id);
  await wait(() => A.client.updates.length > 1);
  same({ ...writeBase, buttons: [bt(`noop:cancelled:${id}`, "已取消自动通过", true)] }, A.client.updates.at(-1)!.card, "已取消窗口 (无 facts / 无菜单, inert)");
  A.click(`${id}|allow`, id);
  await wait(() => A.client.updates.length > 2);
  same({ ...writeBase, facts: [{ label: "审核", value: "Write 未在白名单" }], buttons: [bt(`noop:${id}`, "已经放行", true)] }, A.client.updates.at(-1)!.card, "已处理再点 (inert)");
  A.reset();

  // ② 危险卡: source 变红 (alert), 只留 ❌ / ✅ 确认执行, 「危险」行; 已决: 已通过 (inert)
  p = A.approve({ tool_name: "Bash", tool_input: { command: "find /home/other -name 'wip.log' -delete", description: "批量删除" } });
  await wait(() => A.client.sent.length > 0);
  tpl = cardOf(A.client); id = tpl.task_id; url = tpl.jump_list[0].url;
  const danger = { id, from: { label: "🧙 .probe", tone: "alert" as const }, title: "批量删除", quote: { text: "find /home/other -name 'wip.log' -delete", url },
    facts: [{ label: "危险", value: "命中「批量删除 find -delete」" }], menu: { label: "更多", items: [{ key: `FULLCMD|${id}`, label: "📄 展开完整命令" }] }, links: [{ label: "🔍 完整命令 · 详情", url }] };
  same({ ...danger, buttons: [bt(`${id}|deny`, "❌"), bt(`${id}|allow`, "✅ 确认执行")] }, tpl, "危险卡 (red source, 2 键)");
  A.click(`${id}|allow`, id); await p; await wait(() => A.client.updates.length > 0);
  same({ ...danger, buttons: [bt(`noop:${id}`, "✅ 已通过", true)] }, A.client.updates.at(-1)!.card, "危险卡已决");
  A.reset();

  // ③ 必发卡 (askRules): 标题回落「工具 · 目录/」, 无 danger 行; 拒绝终态
  p = A.approve({ tool_name: "Bash", tool_input: { command: "echo askme now" } });
  await wait(() => A.client.sent.length > 0);
  tpl = cardOf(A.client); id = tpl.task_id; url = tpl.jump_list[0].url;
  const ask1 = { id, from, title: "Bash · proj/", quote: { text: "echo askme now", url }, menu: { label: "更多", items: [{ key: `FULLCMD|${id}`, label: "📄 展开完整命令" }] }, links: [{ label: "🔍 完整命令 · 详情", url }] };
  same({ ...ask1, buttons: [bt(`${id}|deny`, "❌"), bt(`${id}|allow`, "✅ 确认执行")] }, tpl, "必发卡");
  A.click(`${id}|deny`, id); await p; await wait(() => A.client.updates.length > 0);
  same({ ...ask1, facts: [{ label: "审核", value: "命中 askRules「Bash(echo ask…" }], buttons: [bt(`noop:${id}`, "❌ 已拒绝", true)] }, A.client.updates.at(-1)!.card, "必发卡已决 (审核行)");
  A.reset();

  // ④ AskUserQuestion: vote 卡 + 前置 markdown (≡ buildAskqMarkdown); 终态变 button 卡 (卡型可变, 所以 updateCard 收整张新 Card)
  const q = { question: "选哪个方案?", header: "方案", multiSelect: false, options: [{ label: "甲", description: "快" }, { label: "乙" }] };
  p = A.approve({ tool_name: "AskUserQuestion", tool_input: { questions: [q] } });
  await wait(() => A.client.sent.length > 1);
  const pre = A.client.sent[0]!.body.markdown.content as string; tpl = cardOf(A.client); id = tpl.task_id;
  const askqCard: Card = {
    id, from, title: "🤔 🧙 probe 方案",
    body: "**🤔 选哪个方案?**",
    choice: { name: "q", multi: false, submit: { key: `ASKQ|${id}|submit`, label: "提交" }, options: [
      { id: "0", short: "A", label: "甲", hint: "快" }, { id: "1", short: "B", label: "乙" },
      { id: "__chat__", label: "💬 聊聊这个", exclusive: true }, { id: "__cli__", label: "🖥️ 去 CLI 中处理", exclusive: true }] },
  };
  same(askqCard, tpl, "askq 单选 vote 卡");
  assert.equal(pre.endsWith(cardPrelude(askqCard)!), true, "前置 markdown ≡ buildAskqMarkdown (真实消息只多一个 withTagHeader 头)");
  assert.equal(cardPrelude(askqCard), buildAskqMarkdown(q as never), "前置 markdown 与导出的 buildAskqMarkdown 逐字相等");
  // cut-cards 之后 buildAskqCard 直接产出中立 Card (不再是 TemplateCard): 与手写 Card 逐字段相等, 再经适配器渲染 ≡ 线上那张卡。
  assert.deepEqual(J(buildAskqCard(id, q as never, "user:tester#probe")), J(askqCard), "askq 选择卡 ≡ 导出的 buildAskqCard (中立 Card)");
  // 多选 / 分页前缀: mode 1; prefix `(1/2) ` 进 body
  const qm = { ...q, multiSelect: true };
  assert.equal(J((renderTemplateCard({ ...askqCard, id: "m1", body: `**🤔 (1/2) ${q.question}**`, choice: { ...askqCard.choice!, multi: true, submit: { key: "ASKQ|m1|submit", label: "提交" } } }) as any).checkbox).mode, 1);
  assert.equal(cardPrelude({ ...askqCard, body: `**🤔 (1/2) ${q.question}**` }), buildAskqMarkdown(qm as never, "(1/2) "), "分页前缀的前置 markdown");
  A.click(`ASKQ|${id}|submit`, id, { selected_item: [{ question_key: "q", option_ids: { option_id: ["1"] } }] }); await p; await wait(() => A.client.updates.length > 0);
  const askqDone = { id, from, title: "🤔 🧙 probe 方案", subtitle: "选哪个方案?", buttons: [bt(`askq_noop:${id}`, "✅ 乙", true)] };
  same(askqDone, A.client.updates.at(-1)!.card, "askq 终态 (vote → button, subtitle = 题目)");
  // 死卡点击 (超时 / 本地先答已作废 / daemon 重启丢 pending): 没有题目可重画, 只有一张最小终态卡 (没有 source)
  A.click("ASKQ|deadreq|submit", "deadreq", { selected_item: [{ question_key: "q", option_ids: { option_id: ["0"] } }] }); await wait(() => A.client.updates.length > 1);
  same({ id: "deadreq", title: "🤔 问题卡已失效", subtitle: "该卡已超时或已在别处处理，请以最新上下文为准。", buttons: [bt("askq_noop:deadreq", "⌛ 已失效", true)] }, A.client.updates.at(-1)!.card, "askq 死卡点击");
  A.reset();

  // ⑤ ExitPlanMode 计划审批: 计划正文走前置 markdown (Card.body), 卡上一行提示; 「✅ 同意」沿用 style 3 (danger 色)
  p = A.approve({ tool_name: "ExitPlanMode", tool_input: { plan: "# 计划\n1. 改 a\n2. 测试" } });
  await wait(() => A.client.sent.length > 1);
  tpl = cardOf(A.client); id = tpl.task_id;
  const plan: Card = { id, from, title: "📋 计划审批 · 🧙 probe proj/", subtitle: "审阅上方计划后选择:同意开始执行,或让 Agent 继续完善。", body: "**📋 计划待审批**\n\n# 计划\n1. 改 a\n2. 测试",
    buttons: [bt(`PLAN|${id}|revise`, "✏️ 继续改"), { key: `PLAN|${id}|approve`, label: "✅ 同意", tone: "danger" }] };
  same(plan, tpl, "计划审批卡");
  assert.equal(cardPrelude(plan), (A.client.sent[0]!.body.markdown.content as string).replace(/^🧙 probe： /, ""), "计划正文前置 markdown ≡ buildPlanMarkdown");
  A.click(`PLAN|${id}|approve`, id); await p; await wait(() => A.client.updates.length > 0);
  same({ id, from, title: "📋 计划 · 🧙 probe proj/", buttons: [bt(`plan_noop:${id}`, "✅ 已同意 · 开始执行", true)] }, A.client.updates.at(-1)!.card, "计划终态");
  A.reset();
  // 标题放宽: 计划卡 / 确认卡今天的标题上限是 38 (审批卡 26) —— 长目录名下两个口径真会分叉, RenderLimits.titleMax 就是为它留的
  p = A.approve({ tool_name: "ExitPlanMode", cwd: "/home/u/averyveryverylongprojectdirname", tool_input: { plan: "x" } });
  await wait(() => A.client.sent.length > 1);
  tpl = cardOf(A.client); id = tpl.task_id;
  const longPlan: Card = { ...plan, id, title: "📋 计划审批 · 🧙 probe averyveryverylongprojectdirname/", buttons: [bt(`PLAN|${id}|revise`, "✏️ 继续改"), { key: `PLAN|${id}|approve`, label: "✅ 同意", tone: "danger" }] };
  same(longPlan, tpl, "计划卡长标题 (titleMax 38)", { titleMax: 38 });
  assert.notDeepEqual(J(renderTemplateCard(longPlan)), J(tpl), "默认 26 与计划卡的 38 不同: 今天两个口径并存 (见交付说明)");
  A.click(`PLAN|${id}|approve`, id); await p;
  A.reset();

  // ⑥ 确认卡 (config_set 放权): quote 区, ❌ 不改 / ✅ 确认写入; 终态 3 种
  const cf = await requestConfirm({ client: A.client.asClient(), principal: "user:tester", who: "probe", title: "放权: danger.skipAll", body: "danger.skipAll: false → true", timeoutMs: 5000 });
  tpl = cardOf(A.client); id = tpl.task_id;
  const cfBase = { id, from, title: "⚙️ 放权: danger.skipAll", quote: { text: "danger.skipAll: false → true" } };
  same({ ...cfBase, buttons: [bt(`CONFIRM|${id}|no`, "❌ 不改"), bt(`CONFIRM|${id}|yes`, "✅ 确认写入")] }, tpl, "确认卡");
  A.click(`CONFIRM|${id}|yes`, id); await cf.decided; await wait(() => A.client.updates.length > 0);
  same({ ...cfBase, buttons: [bt(`confirm_noop:${id}`, "✅ 已确认写入", true)] }, A.client.updates.at(-1)!.card, "确认卡终态");
  A.click(`CONFIRM|${id}|yes`, id); await wait(() => A.client.updates.length > 1);
  same({ id, from: { label: "🧙 .agentteam", tone: "normal" }, title: "⚙️ 确认卡", quote: { text: "" }, buttons: [bt(`confirm_noop:${id}`, "⌛ 已失效", true)] }, A.client.updates.at(-1)!.card, "确认卡已失效 (空 quote 区照发)");
  A.reset();
  await A.close();

  // ⑦ 批量卡: 同 session 同工具并发合流; id = batchId, 键 B|<id>|<decision>, 终态 B-noop:
  const B = await mkApproval(80);
  const ps = [0, 1, 2].map((i) => B.approve({ session_id: "sb", tool_name: "Bash", tool_input: { command: `cat file${i}.txt`, description: "读" + i } }));
  await wait(() => B.client.sent.length > 0);
  tpl = cardOf(B.client); id = tpl.task_id;
  const batch = { id, from, title: "probe · Bash ×3", quote: { text: "1. cat file0.txt\n2. cat file1.txt\n3. cat file2.txt" } };
  same({ ...batch, buttons: [bt(`B|${id}|deny`, "❌"), bt(`B|${id}|allow_window`, "⏱10h自动过"), bt(`B|${id}|allow_always`, "✅总是"), bt(`B|${id}|allow`, "✅ ×3")] }, tpl, "批量卡");
  B.click(`B|${id}|allow`, id); await Promise.all(ps); await wait(() => B.client.updates.length > 0);
  same({ ...batch, buttons: [bt(`B-noop:${id}`, "✅ 已通过 ×3", true)] }, B.client.updates.at(-1)!.card, "批量卡已决");
  B.click(`B|${id}|allow`, id); await wait(() => B.client.updates.length > 1);
  same({ ...batch, buttons: [bt(`B-noop:${id}`, "已经放行", true)] }, B.client.updates.at(-1)!.card, "批量卡再点");
  await B.close();

  // ⑧ /ask (ask.ts): 无 source, 副标题 = detail, 按钮 style 取调用方给的 (缺省 primary → 1), 文案 ≤10 字 (buttonMax 10), 标题 ≤26
  const ac = new FakeWecomClient();
  const ask = makeAskHandler(ac.asClient(), log);
  const mkReq = (b: unknown) => (async function* () { yield Buffer.from(JSON.stringify(b)); })() as never;
  const res = { writeHead() { return this; }, end() { return this; }, setHeader() { /* noop */ } } as never;
  const longTitle = "一个相当长相当长的标题超过二十六个字符啦啦啦啦啦啦啦啦啦啦啦啦啦啦啦啦";
  void ask(mkReq({ chat: "chat:wrAsk", title: longTitle, detail: "细节", options: [{ key: "a", label: "确定这么做吧好的好的好的好的", style: 3 }, { key: "b", label: "不" }], timeoutSec: 5 }), res);
  await wait(() => ac.sent.length > 0);
  tpl = ac.sent.at(-1)!.body.template_card; id = tpl.task_id;
  same({ id, title: longTitle, subtitle: "细节", buttons: [{ key: `ASK|${id}|a`, label: "确定这么做吧好的好的好的好的", tone: "danger" }, { key: `ASK|${id}|b`, label: "不", tone: "primary" }] }, tpl, "/ask 卡 (截断: 标题 26 / 按钮 10)", { buttonMax: 10 });
  assert.equal(tpl.main_title.title.length, 26); assert.equal(tpl.button_list[0].text.length, 10);
  assert.equal(ac.sent.at(-1)!.chat, "wrAsk", "ask.ts 发给裸 chatid —— 适配器 addrOf 反解后同值");
  void ask(mkReq({ chat: "chat:wrAsk", title: "无详情", options: [{ key: "a", label: "好" }], timeoutSec: 5 }), res);
  await wait(() => ac.sent.length > 1);
  tpl = ac.sent.at(-1)!.body.template_card; id = tpl.task_id;
  same({ id, title: "无详情", buttons: [{ key: `ASK|${id}|a`, label: "好", tone: "primary" }] }, tpl, "/ask 卡 (无 detail)", { buttonMax: 10 });
  drainForReload();

  // ⑨ mirror-bridge 的两类卡: builder 已从 MirrorBridge 闭包抽成导出的纯函数 (cut-bridge), 这里对**真 builder** 的产物逐字段比对 ——
  //    金标准是迁出前闭包里 builder 的字面输出 (企微 template_card 形态), 不再靠源码字面守卫。
  //    mirror-bridge 自建的企微传输 (无 registry 时) 用 MIRROR_CARD_LIMITS 放宽到不截断: 这几张卡今天都不截, 这里也钉住「放宽后与旧字面逐字一致」。
  const wide = { titleMax: Infinity, subtitleMax: Infinity, buttonMax: Infinity } as const;
  same(toolDetailCard("t1", 3, ""), { card_type: "button_interaction", main_title: { title: "本轮工具调用" }, sub_title_text: "共 3 次调用，点击查看详情", task_id: "t1", button_list: [{ text: "查看详情", style: 1, key: "TOOL_DETAIL|t1" }] }, "工具详情卡 (无徽标)", wide);
  same(toolDetailCard("t2", 12, " 🧙 .AliceWhiteTheLongNamed "), { card_type: "button_interaction", main_title: { title: "🧙 .AliceWhiteTheLongNamed · 本轮工具调用" }, sub_title_text: "共 12 次调用，点击查看详情", task_id: "t2", button_list: [{ text: "查看详情", style: 1, key: "TOOL_DETAIL|t2" }] }, "工具详情卡 (长徽标不截: 旧 builder 不截断)", wide);
  assert.equal(TOOL_DETAIL_PREFIX, "TOOL_DETAIL|");
  same(hookReviewCard("h1", 2), { card_type: "vote_interaction", source: { desc: "Codex hook 信任审查" }, main_title: { title: "2 个 Codex hooks 需要审查" }, task_id: "h1",
    checkbox: { question_key: "action", mode: 0, option_list: [{ id: "review", text: "查看 hooks" }, { id: "trust", text: "精确授信并继续" }, { id: "skip", text: "不授信并继续" }] },
    submit_button: { text: "选择操作", key: "codex-hook-review:h1:submit" } }, "Codex hook 审查卡 (from 无 tone → 不写 desc_color; submit.label = 状态文案)", wide);
  same(hookReviewCard("h1", 5, "等待确认"), { card_type: "vote_interaction", source: { desc: "Codex hook 信任审查" }, main_title: { title: "5 个 Codex hooks 需要审查" }, task_id: "h1",
    checkbox: { question_key: "action", mode: 0, option_list: [{ id: "review", text: "查看 hooks" }, { id: "trust", text: "精确授信并继续" }, { id: "skip", text: "不授信并继续" }] },
    submit_button: { text: "等待确认", key: "codex-hook-review:h1:submit" } }, "Codex hook 审查卡 (自定义状态文案)", wide);
  same(hookReviewProgressCard("h1", "正在处理 Codex hooks"), { card_type: "vote_interaction", source: { desc: "Codex hook 信任审查" }, main_title: { title: "正在处理 Codex hooks" }, task_id: "h1",
    checkbox: { question_key: "status", mode: 0, option_list: [{ id: "pending", text: "请稍候" }] }, submit_button: { text: "处理中…", key: "codex-hook-review:h1:pending" } }, "Codex hook 处理中卡", wide);
  const review = (hooks: number, status: string): Card => hookReviewCard("h1", hooks, status);
  assert.equal(cardPrelude(review(2, "x")), undefined, "没有 body / hint 的卡没有前置 markdown");

  // ⑩ /card 把调用方给的**原始 TemplateCard** 直接转发 —— 无损进不了中立 Card: cut-cards 决定保留为企微专有逃生口 (ask.ts makeCardHandler 原样不动); 这里只钉「中立 Card 的渲染不改写已是企微形态的值」:
  //    截断口径 (今天各 builder 自己截) 的单测
  assert.equal(J(renderTemplateCard({ id: "x", title: "一二三四五六七八九十".repeat(4), buttons: [{ key: "k", label: "按钮文案超过十个字符的按钮" }] }, { buttonMax: 10 }) as any).main_title.title.length, 26);
  assert.equal(J(renderTemplateCard({ id: "x", title: "t", subtitle: "字".repeat(500) }) as any).sub_title_text.length, 480, "副标题 480");
  assert.equal(J(renderTemplateCard({ id: "x", title: "t", from: { label: "🧙 .averyverylongname" } }, { fromMax: 13 }) as any).source.desc, "🧙 .averyver…", "source 13 (审批卡的口径; 同 TRUNC 按 UTF-16 长度计)");
  assert.deepEqual(J(renderTemplateCard({ id: "z", title: "t", buttons: [{ key: "", label: "已处理", inert: true }] }) as any).button_list, [{ text: "已处理", style: 4, key: "noop:z" }], "inert 且没给 key → noop:<id> (企微要求每个按钮有 key)");
  console.log("  ✓ [wecom] 卡片金标准: 审批 (待决 / 已决 / 时间窗 / 取消 / 再点 / 危险 / 必发) · 批量 · askq (vote ↔ button) · 计划 · 确认 · /ask · 工具详情 · Codex 审查, 逐字段 ≡ 现有 builder");
}

// ── 空文本: 不发空 markdown / 空评论 (splitMarkdown("") === [""]), 素材照发 ─────────────
{
  const client = new FakeWecomClient();
  client.replyBody = () => ({});
  const t = createWecomTransport({ client: client.asClient(), cfg: mkCfg(), log, channels: () => ["T1"] });
  await t.send({ kind: "group", chat: "wrG" }, { md: "", files: [{ path: "/nonexistent/a.png", kind: "image", name: "a.png" }] });
  assert.equal(client.sent.some((s) => s.body.msgtype === "markdown"), false, "md 空 → 不发 markdown");
  await t.send({ kind: "group", chat: "wrG" }, { md: " \n " });
  assert.equal(client.sent.some((s) => s.body.msgtype === "markdown"), false, "全空白同样不发");
  const r = await t.send({ kind: "thread", container: "T1", root: "P1" }, { md: "" });
  assert.equal(r.ok, true);
  assert.equal(client.replies.length, 0, "帖子: 空文本且无素材不发空评论");
  console.log("  ✓ [wecom] 空文本不发空 markdown / 空评论");
}

console.log("transport-wecom: all ok");
process.exit(0);
