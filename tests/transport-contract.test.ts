// 接入层契约 (shared/transport.ts · shared/card.ts · shared/room-kind.ts · daemon/transports.ts · config transports 节):
//   1. 假传输跑通 runTransportContract (原生卡 / 编号菜单 / 纯文本三种 caps, 有无占位 / 线程)
//   2. room-kind 推断与现有 isBoundRoom / roomMark / room-view roomKindOf 的判定对得上
//   3. 中立 Card 的菜单降级 (cardToMarkdown / menuReplyToAction) 与 wx-text 同口径
//   4. registry: of() 顺序与企微兜底 / 出站中间件 / 入站汇流
//   5. config: transports 节只加不动 bot / weixin
import assert from "node:assert/strict";
import { cardAck, cardMenuOf, cardToMarkdown, menuReplyToAction } from "../shared/card.js";
import { ConfigSchema } from "../shared/config.js";
import { resolve } from "../shared/config-meta.js";
import { renderCard } from "../shared/wx-text.js";
import { emptyRoom, isBoundRoom, roomMark } from "../shared/room.js";
import { roomKindOf } from "../shared/room-view.js";
import { KIND_SPECS, ROOM_KINDS, isBoundId, kindOf, kindOfId, supports, transportOfRoomId } from "../shared/room-kind.js";
import { capsProblems, pickedIds, type Card, type HumanLine, type InboundSink, type Transport } from "../shared/transport.js";
import { createTransportRegistry, type OutboundMiddleware } from "../daemon/transports.js";
import { createFakeTransport, fakeCaps } from "./support/fake-transport.js";
import { runTransportContract } from "./support/transport-contract.js";

// ── 1. 契约 ──────────────────────────────────────────────────────────
await runTransportContract("fake-feishu/native", () => createFakeTransport({ id: "feishu" }));
await runTransportContract("fake-slack/native-no-window", () => createFakeTransport({ id: "slack", caps: { cardUpdateWindowMs: null } }));
await runTransportContract("fake-feishu/menu-cards", () => createFakeTransport({ id: "feishu", caps: { cards: "menu", cardUpdateWindowMs: null, placeholder: null } }));
await runTransportContract("fake-slack/no-cards-no-threads", () => createFakeTransport({
  id: "slack", caps: { cards: "none", cardUpdateWindowMs: null, threads: false, createThread: false, history: false, placeholder: null, media: "none" },
}));

// caps 自洽性检查本身: 自相矛盾的 caps 要被点出来
assert.deepEqual(capsProblems(fakeCaps()), []);
assert.ok(capsProblems(fakeCaps({ threads: false, createThread: true })).some((p) => p.includes("createThread")));
assert.ok(capsProblems(fakeCaps({ cards: "none", cardUpdateWindowMs: 5000 })).length > 0);
assert.ok(capsProblems(fakeCaps({ maxTextBytes: 0 })).length > 0);

// ── 2. room-kind ─────────────────────────────────────────────────────
const IDS = ["chat:wrABC", "chat:wrABC~bot", "chat:wx_o9cq80", "user:alice", "topic:T1/P1", "chat:CiDry/juK", "me:alice",
  "dm:w000000000001|w000000000002", "adhoc:abcdef01", "feishu:chat:oc_1", "feishu:user:ou_1", "feishu:thread:oc_1/r1", "slack:thread:C1/1700000000.1"];
for (const id of IDS) {
  assert.equal(isBoundId(id), isBoundRoom(id), `isBoundId ≡ isBoundRoom: ${id}`);
  assert.equal(KIND_SPECS[kindOf(id)].bound, isBoundRoom(id), `kind.bound ≡ isBoundRoom: ${id}`);
  // 命名空间 id (feishu: / slack:) 也一并核对: roomMark / KIND_BY_PREFIX 已改读 kind 表 (P2-cut-room)
  assert.equal(KIND_SPECS[kindOf(id)].mark, roomMark(id), `kind.mark ≡ roomMark: ${id}`);
  // 旧表 (room-view KIND_BY_PREFIX) 推出的旧 kind 值喂回 kindOf, 结果必须与只看 id 一致
  const legacy = roomKindOf(emptyRoom(id));
  assert.equal(kindOf(id, legacy), kindOf(id), `旧 kind(${legacy}) 与 id 推断一致: ${id}`);
}
assert.equal(isBoundId(""), false);
const EXPECT: Record<string, string> = {
  "chat:wrABC": "group", "chat:wrABC~bot": "group", "chat:wx_o9cq80": "group", "user:alice": "direct", "topic:T1/P1": "thread",
  "me:alice": "me", "dm:w000000000001|w000000000002": "dm", "adhoc:abcdef01": "adhoc",
  "feishu:chat:oc_1": "group", "feishu:user:ou_1": "direct", "feishu:thread:oc_1/r1": "thread", "slack:thread:C1/1700000000.1": "thread",
};
for (const [id, k] of Object.entries(EXPECT)) assert.equal(kindOfId(id), k, `kindOfId(${id})`);
// open op 上的值: 新 kind 直接用; 旧值映射; 粗粒度旧值让位给更细的 id
assert.equal(kindOf("chat:wrABC", "container"), "container");
assert.equal(kindOf("chat:wrABC", "channel"), "container", "旧 channel → container");
assert.equal(kindOf("topic:T/P", "topic-post"), "thread");
assert.equal(kindOf("chat:wrABC", "topic-post"), "thread", "旧 topic-post 即使 id 看不出也是 thread");
assert.equal(kindOf("user:alice", "wecom-dm"), "direct");
assert.equal(kindOf("chat:wx_a", "wx"), "group");
assert.equal(kindOf("me:alice", "wecom-group"), "me", "me: 被旧版写成 wecom-group, id 更细听 id");
assert.equal(kindOf("topic:T/P", "wecom-group"), "thread");
assert.equal(kindOf("dm:a|b", "dm"), "dm");
assert.equal(kindOf("chat:wrABC", "garbage"), "group", "不认识的值回落 id 推断");
assert.equal(kindOf("chat:wrABC", undefined), "group");
// 传输归属
assert.equal(transportOfRoomId("feishu:chat:oc_1"), "feishu");
assert.equal(transportOfRoomId("slack:user:U1"), "slack");
assert.equal(transportOfRoomId("chat:wx_o9cq80"), "weixin");
assert.equal(transportOfRoomId("chat:wrABC"), "wecom");
assert.equal(transportOfRoomId("user:alice"), "wecom");
assert.equal(transportOfRoomId("topic:T/P"), "wecom");
assert.equal(transportOfRoomId("me:alice"), "wecom");
assert.equal(transportOfRoomId("dm:a|b"), undefined);
assert.equal(transportOfRoomId("adhoc:abcdef01"), undefined);
// 规则位: 与 room.ts 现行规则对得上的几处
assert.deepEqual(ROOM_KINDS.filter((k) => KIND_SPECS[k].bound), ["group", "direct", "thread", "me"]);
assert.deepEqual(ROOM_KINDS.filter((k) => KIND_SPECS[k].wakeHostOnHuman), ["group", "direct", "thread", "me"], "无点名人话给 host ≡ 绑定 room");
assert.deepEqual(ROOM_KINDS.filter((k) => KIND_SPECS[k].onboarding), ["group"]);
assert.deepEqual(ROOM_KINDS.filter((k) => KIND_SPECS[k].hostByContainer), ["thread", "container"]);
assert.equal(KIND_SPECS.container.writable, false);
// 能力要求
const noThreads = fakeCaps({ threads: false, createThread: false, history: false, placeholder: null, cards: "none", media: "none" });
assert.deepEqual(supports("group", noThreads), { ok: true, missing: [], degraded: ["placeholder", "cards", "media"] });
assert.deepEqual(supports("thread", noThreads), { ok: false, missing: ["threads"], degraded: ["cards", "media", "createThread"] });
assert.deepEqual(supports("container", noThreads), { ok: false, missing: ["createThread"], degraded: ["history"] });
assert.deepEqual(supports("thread", fakeCaps()), { ok: true, missing: [], degraded: [] });
assert.deepEqual(supports("dm", noThreads), { ok: true, missing: [], degraded: [] });

// ── 3. 中立 Card → 编号菜单 ──────────────────────────────────────────
const approval: Card = {
  id: "r1", from: { label: "👮 .alice", tone: "alert" }, title: "部署到生产", quote: { text: "kubectl apply -f x.yaml", url: "http://x/detail" },
  facts: [{ label: "危险", value: "命中「kubectl apply」" }], links: [{ label: "🔍 完整命令 · 详情", url: "http://x/detail" }],
  menu: { label: "更多", items: [{ key: "FULLCMD|r1", label: "📄 展开完整命令" }] },
  buttons: [{ key: "r1|deny", label: "❌" }, { key: "r1|allow", label: "✅ 确认执行", tone: "danger" }],
};
const md = cardToMarkdown(approval, { code: "k7q" });
assert.ok(md.includes("**部署到生产**") && md.includes("> kubectl apply -f x.yaml") && md.includes("危险: 命中「kubectl apply」"));
assert.ok(md.includes("【1】❌  【2】✅ 确认执行") && md.includes("回数字作答 · 短码 k7q"));
assert.ok(!md.includes("展开完整命令"), "次要菜单默认不编号 (同 wx-text.renderCard)");
assert.ok(cardToMarkdown(approval, { secondary: true }).includes("【3】📄 展开完整命令"));
assert.deepEqual(menuReplyToAction(approval, "2"), { key: "r1|allow", selections: [] });
assert.deepEqual(menuReplyToAction(approval, "k7q 1"), { code: "k7q", key: "r1|deny", selections: [] });
assert.equal(menuReplyToAction(approval, "3"), undefined, "越界");
assert.equal(menuReplyToAction(approval, "1 2"), undefined, "按钮卡不能多选");
assert.deepEqual(menuReplyToAction(approval, "3", { secondary: true }), { key: "FULLCMD|r1", selections: [] });
assert.equal(menuReplyToAction(approval, "好的"), undefined);

const askq: Card = {
  id: "q1", title: "🤔 选方案", body: "**🤔 用哪个?**",
  choice: {
    name: "q", multi: true, submit: { key: "ASKQ|q1|submit", label: "提交" },
    options: [{ id: "0", label: "方案甲", short: "A", hint: "快" }, { id: "1", label: "方案乙", short: "B" }, { id: "__cli__", label: "🖥️ 去 CLI 中处理", exclusive: true }],
  },
};
assert.ok(cardToMarkdown(askq).includes("可多选"));
assert.deepEqual(menuReplyToAction(askq, "1 2"), { key: "ASKQ|q1|submit", selections: [{ question: "q", ids: ["0", "1"] }] });
assert.deepEqual(menuReplyToAction(askq, "3")?.selections, [{ question: "q", ids: ["__cli__"] }]);
assert.equal(menuReplyToAction({ ...askq, choice: { ...askq.choice!, multi: false } }, "1 2"), undefined, "单选多填");
assert.deepEqual(pickedIds({ selections: [{ question: "q", ids: ["0", "1"] }] }), ["0", "1"]);
assert.deepEqual(pickedIds({ selections: [] }), []);

// 终态卡: 按钮是 inert 的状态行, 不编号、不叫人回数字
const done: Card = { ...approval, buttons: [{ key: "noop:r1", label: "✅ 已通过", inert: true }] };
assert.equal(cardMenuOf(done).kind, "none");
assert.ok(cardToMarkdown(done).includes("→ ✅ 已通过") && !cardToMarkdown(done).includes("回数字"));
assert.equal(cardAck(done, "k7q"), "k7q → ✅ 已通过");
// 与 wx-text.renderCard 同口径: 同一张 (按钮 + 元信息) 卡, 菜单行与作答提示一致
const wxMenu = renderCard({
  main_title: { title: "部署到生产" }, horizontal_content_list: [{ keyname: "危险", value: "命中" }],
  button_list: [{ text: "❌", key: "r1|deny" }, { text: "✅", key: "r1|allow" }],
}, "k7q").split("\n");
const ours = cardToMarkdown({ id: "r1", title: "部署到生产", facts: [{ label: "危险", value: "命中" }], buttons: [{ key: "r1|deny", label: "❌" }, { key: "r1|allow", label: "✅" }] }, { code: "k7q" }).split("\n");
assert.deepEqual(ours.slice(-2), wxMenu.slice(-2), "菜单行 + 作答提示与 wx-text 一致");

// ── 4. registry ──────────────────────────────────────────────────────
{
  const reg = createTransportRegistry();
  const fx = createFakeTransport({ id: "feishu" });
  const sl = createFakeTransport({ id: "slack" });
  // 企微 / 微信用最小 stub: owns 很宽松 (企微什么都认), 兜底语义由 registry 保证
  const stub = (id: "wecom" | "weixin", owns: (r: string) => boolean): Transport => ({
    ...createFakeTransport({ id: "feishu" }).transport, id, owns,
    addrOf: (r) => (owns(r) ? { kind: "group", chat: r.replace(/^[a-z]+:/, "") } : undefined),
    roomOf: (a) => (a.kind === "group" ? "chat:" + a.chat : ""),
    send: async () => ({ ok: true, msgId: id + "-1" }),
  });
  const wecom = stub("wecom", () => true);
  const weixin = stub("weixin", (r) => r.startsWith("chat:wx_"));
  reg.register(wecom); // 先注册企微: of() 仍应先问别的
  reg.register(weixin);
  reg.register(fx.transport);
  reg.register(sl.transport);
  assert.throws(() => reg.register(fx.transport), /already registered/);
  assert.equal(reg.of("feishu:chat:oc_1")?.id, "feishu");
  assert.equal(reg.of("slack:user:U1")?.id, "slack");
  assert.equal(reg.of("chat:wx_abc")?.id, "weixin", "非企微优先于企微的宽松 owns");
  assert.equal(reg.of("chat:wrABC")?.id, "wecom", "旧 id 兜底企微");
  assert.equal(reg.of("user:alice")?.id, "wecom");
  assert.equal(reg.of("dm:w000000000001|w000000000002"), undefined, "不绑传输的 room 没有传输");
  assert.equal(reg.of("adhoc:abcdef01"), undefined);
  assert.equal(reg.all().length, 4);

  // 出站中间件: before 改写 / 丢弃, after 看结果 (含丢弃), 抛错不拦出站
  const seen: string[] = [];
  const footer: OutboundMiddleware = { name: "footer", before: (_c, m) => ({ ...m, md: m.md + " ✦" }) };
  const gate: OutboundMiddleware = { name: "empty-gate", before: (_c, m) => (m.md.trim() === "✦" ? { drop: "empty" } : m) };
  const tap: OutboundMiddleware = { name: "tap", after: (c, r) => { seen.push(`${c.what}:${c.transport}:${r.ok}`); } };
  const boom: OutboundMiddleware = { name: "boom", after: () => { throw new Error("记账炸了"); } };
  reg.use(footer); reg.use(gate); reg.use(tap); reg.use(boom);
  await reg.start({ message: () => undefined, action: () => undefined, lifecycle: () => undefined });
  const r1 = await reg.send("feishu:chat:oc_1", { md: "hi" });
  assert.equal(r1.ok, true);
  assert.equal(fx.outbox.at(-1)?.kind === "text" && fx.outbox.at(-1)!.kind === "text" ? (fx.outbox.at(-1) as { text: string }).text : "", "hi ✦", "before 链改写了出站");
  const r2 = await reg.send("feishu:chat:oc_1", { md: "" });
  assert.equal(r2.ok, true);
  assert.match(r2.reason ?? "", /empty/, "gate 丢弃 = ok:true + 原因");
  assert.equal(fx.outbox.length, 1, "被丢弃的没发出去");
  const r3 = await reg.send("dm:w000000000001|w000000000002", { md: "x" });
  assert.equal(r3.ok, false, "无传输 = 失败不抛");
  const rc = await reg.sendCard("slack:chat:C1", { id: "c", title: "t", buttons: [{ key: "k", label: "ok" }] });
  assert.equal(rc.ok, true);
  assert.deepEqual(seen, ["text:feishu:true", "text:feishu:true", "card:slack:true"]);

  // 入站汇流: 各传输的 message / action / lifecycle 都进同一个 sink
  const got: string[] = [];
  const reg2 = createTransportRegistry();
  const fa = createFakeTransport({ id: "feishu" });
  const sb = createFakeTransport({ id: "slack" });
  reg2.register(fa.transport); reg2.register(sb.transport);
  const sink: InboundSink = {
    message: (l: HumanLine) => { got.push(`msg:${l.transport}`); },
    action: (a) => { got.push(`act:${a.transport}`); },
    lifecycle: (e) => { got.push(`life:${e.transport}:${e.state}`); },
  };
  await reg2.start(sink);
  await fa.emitMessage(); await sb.emitMessage();
  assert.deepEqual(got.sort(), ["life:feishu:up", "life:slack:up", "msg:feishu", "msg:slack"]);
  assert.deepEqual(reg2.status(), { feishu: { up: true }, slack: { up: true } });
  // 某个传输起不来: 记成 fatal, 别的照常
  const broken: Transport = { ...createFakeTransport({ id: "slack" }).transport, id: "weixin", start: async () => { throw new Error("登录失败"); } };
  const reg3 = createTransportRegistry();
  reg3.register(broken); reg3.register(createFakeTransport({ id: "feishu" }).transport);
  const life: string[] = [];
  await reg3.start({ message: () => undefined, action: () => undefined, lifecycle: (e) => { life.push(`${e.transport}:${e.state}`); } });
  assert.deepEqual(life.sort(), ["feishu:up", "weixin:fatal"]);
  await reg2.stop();
  assert.deepEqual(reg2.status(), { feishu: { up: false }, slack: { up: false } });

  // inboundRoom 钩子优先于 roomOf
  const hooked: Transport = { ...createFakeTransport({ id: "feishu" }).transport, inboundRoom: () => "feishu:thread:oc_1/hooked" };
  const reg4 = createTransportRegistry();
  reg4.register(hooked);
  const line = { transport: "feishu", addr: { kind: "group", chat: "oc_1" } } as HumanLine;
  assert.equal(reg4.roomOfLine(line), "feishu:thread:oc_1/hooked");
  assert.equal(createTransportRegistry().roomOfLine(line), undefined);
}

// ── 5. config ────────────────────────────────────────────────────────
{
  const base = { bot: { botId: "b", secret: "s" } };
  const none = ConfigSchema.parse(base);
  assert.deepEqual(none.transports, { accounts: {} }, "缺省 = 谁都不启用 (accounts 默认空表)");
  assert.equal(none.bot.botId, "b", "bot.* 原样");
  assert.ok(none.weixin.baseUrl, "weixin.* 原样");
  const full = ConfigSchema.parse({
    ...base,
    transports: {
      feishu: { appId: "cli_x", appSecret: "sec", domain: "lark", botName: "wz" },
      slack: { botToken: "xoxb-1", appToken: "xapp-1", signingSecret: "sg" },
    },
  });
  assert.equal(full.transports.feishu?.domain, "lark");
  assert.equal(full.transports.feishu?.encryptKey, undefined);
  assert.equal(full.transports.slack?.botName, "");
  assert.equal(ConfigSchema.parse({ ...base, transports: { feishu: { appId: "a", appSecret: "b" } } }).transports.feishu?.domain, "feishu", "domain 缺省 feishu");
  assert.equal(ConfigSchema.safeParse({ ...base, transports: { feishu: { appId: "a" } } }).success, false, "缺 appSecret 被拒");
  assert.equal(ConfigSchema.safeParse({ ...base, transports: { slack: { botToken: "x" } } }).success, false, "缺 appToken 被拒");
  assert.equal(ConfigSchema.safeParse({ ...base, transports: { feishu: { appId: "a", appSecret: "b", domain: "x" } } }).success, false);
}

// 凭据整节 hidden: config_set 动不了, config_get 也看不到
for (const p of [["transports"], ["transports", "feishu", "appSecret"], ["transports", "slack", "botToken"]]) {
  assert.equal(resolve(ConfigSchema, p)?.gate, "hidden", p.join("."));
}

console.log("transport-contract.test: ok");
