// 多企微 bot (命名账号 kind:"wecom") 阶段 1: 命名空间 / 配置 / registry 分路 / 收发 / 改卡走原 bot / 同群先到先得 / fatal 只摘该实例。
// 全部用假 WSClient (tests/support/fake-wecom-client.ts), 不碰网络。运行: npx tsx tests/wecom-multi.test.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { WSAuthFailureError } from "@wecom/aibot-node-sdk";
import { instanceKey, isNamedWecom, nsPrefix, parseNs, stripAccount, stripNs, validAccountName } from "../shared/account-ns.js";
import { chatOwnerIn, nativeGroupOf, nativeKeyOf } from "../shared/chat-owner.js";
import { ConfigSchema, type Config } from "../shared/config.js";
import { accountOfRoomId, kindOfId, transportOfRoomId } from "../shared/room-kind.js";
import { allowFromOf, approversOf, instanceCfgOf } from "../shared/instance-policy.js";
import { DAEMON } from "../shared/room.js";
import type { Card, CardAction, HumanLine, InboundSink } from "../shared/transport.js";
import { cardPortOfRegistry } from "../daemon/card-port.js";
import { installInboundRouter } from "../daemon/inbound.js";
import { openRoomStore } from "../daemon/rooms.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { createWecomTransport } from "../daemon/transport/wecom/index.js";
import { createNamedWecom, detachOnFatal, planNamedWecom } from "../daemon/wecom-accounts.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";
import type { DaemonWs } from "../daemon/ws.js";
import { endpointViews } from "../shared/transport-view.js";
import { FakeWecomClient } from "./support/fake-wecom-client.js";

const log = pino({ level: "silent" });
const ROOT = mkdtempSync(join(tmpdir(), "wecom-multi-"));

// ── 1. 命名空间: 默认企微无前缀 (老 id 一字不变), 命名账号 wecom@b2: ──
assert.equal(parseNs("chat:wrA"), undefined, "默认企微群 id 不带前缀");
assert.equal(parseNs("user:alice"), undefined);
assert.equal(parseNs("wecom:alice"), undefined, "`wecom:` 不是合法前缀 (默认企微没有前缀)");
assert.equal(parseNs("wecom@default:chat:x"), undefined, "显式 @default 不合法");
assert.deepEqual(parseNs("wecom@b2:chat:wrA"), { kind: "wecom", account: "b2", rest: "chat:wrA" });
assert.deepEqual(parseNs("wecom@b2:alice"), { kind: "wecom", account: "b2", rest: "alice" });
assert.deepEqual(parseNs("feishu:ou_x"), { kind: "feishu", account: "default", rest: "ou_x" }, "飞书老形状不变");
assert.equal(nsPrefix("wecom"), "", "默认企微 = 空前缀"); assert.equal(nsPrefix("wecom", "b2"), "wecom@b2:");
assert.equal(instanceKey("wecom"), "wecom"); assert.equal(instanceKey("wecom", "b2"), "wecom#b2");
assert.equal(stripNs("wecom@b2:chat:wrA"), "chat:wrA"); assert.equal(stripAccount("wecom@b2:chat:wrA"), "chat:wrA", "去账号段 = 默认企微的同一个群");
assert.equal(validAccountName("b2"), true);
assert.equal(isNamedWecom({ transport: "wecom", account: "b2" }), true);
assert.equal(isNamedWecom({ transport: "wecom" }), false); assert.equal(isNamedWecom({ transport: "wecom", account: "default" }), false); assert.equal(isNamedWecom({ transport: "feishu", account: "b2" }), false);
assert.equal(transportOfRoomId("wecom@b2:chat:wrA"), "wecom"); assert.equal(accountOfRoomId("wecom@b2:chat:wrA"), "b2"); assert.equal(accountOfRoomId("chat:wrA"), undefined);
assert.equal(kindOfId("wecom@b2:chat:wrA"), "group"); assert.equal(kindOfId("wecom@b2:user:alice"), "direct");
// 同群争主: 默认企微群 room 与命名企微群 room 是同一个原生群 (nativeGroupOf 本身不变)
assert.equal(nativeGroupOf("chat:wrA"), undefined, "nativeGroupOf 不变");
assert.equal(nativeKeyOf("chat:wrA"), "chat:wrA"); assert.equal(nativeKeyOf("wecom@b2:chat:wrA"), "chat:wrA"); assert.equal(nativeKeyOf("wecom@b2:user:alice"), undefined, "单聊不争"); assert.equal(nativeKeyOf("chat:wx_o9"), undefined, "微信不争");

// ── 2. 配置: accounts 接受 kind:"wecom"; 账号名同规则; 暗号键 wecom#b2; 实例策略回落全局 ──
const mkCfg = (over: Record<string, unknown> = {}): Config =>
  ConfigSchema.parse({
    bot: { botId: "aibDEFAULT", secret: "sd" }, daemon: { stateDir: join(ROOT, "state") },
    wrc: { allowFrom: ["user:alice"], mirror: { inboxDir: join(ROOT, "inbox") } }, defaultChat: "user:alice",
    transports: { accounts: { b2: { kind: "wecom", botId: "aibB2", secret: "s2", allowFrom: ["wecom@b2:bob"], approvers: ["wecom@b2:bob"] }, b3: { kind: "wecom", botId: "aibB3", secret: "s3" } } },
    ...over,
  });
const cfg = mkCfg();
assert.equal(cfg.transports.accounts.b2!.kind, "wecom"); assert.equal((cfg.transports.accounts.b2 as { websocketUrl: string }).websocketUrl, "wss://openws.work.weixin.qq.com");
assert.throws(() => mkCfg({ transports: { accounts: { default: { kind: "wecom", botId: "x", secret: "y" } } } }), /账号名/);
assert.throws(() => mkCfg({ transports: { accounts: { b2: { kind: "wecom", botId: "", secret: "y" } } } }), /botId|String must contain/);
assert.doesNotThrow(() => mkCfg({ claim: { phrases: { "wecom#b2": "long-enough-phrase" } } }));
assert.deepEqual(instanceCfgOf(cfg, "wecom", "b2")?.allowFrom, ["wecom@b2:bob"]); assert.equal(instanceCfgOf(cfg, "wecom"), undefined, "默认企微没有实例节 (读顶层 bot + 全局名单)");
assert.deepEqual(allowFromOf(cfg, "wecom", "b2"), ["user:alice", "wecom@b2:bob"], "全局 ∪ 实例");
assert.deepEqual(allowFromOf(cfg, "wecom"), ["user:alice"], "默认企微只有全局名单");
assert.deepEqual(approversOf(cfg, "wecom", "b2"), ["wecom@b2:bob"]);
// botId 重复 (含与默认 bot 重复) 的命名实例整条拒掉: 同 bot 两处连会互相踢
{
  const dup = mkCfg({ transports: { accounts: { b2: { kind: "wecom", botId: "aibB2", secret: "s" }, b3: { kind: "wecom", botId: "aibB2", secret: "s" }, b4: { kind: "wecom", botId: "aibDEFAULT", secret: "s" } } } });
  const plan = planNamedWecom(dup);
  assert.deepEqual(plan.accounts.map(([n]) => n), ["b2"]); assert.deepEqual(plan.rejected.map(([n]) => n).sort(), ["b3", "b4"]);
}

// ── 3. 起三个实例: 默认 + b2 + b3, 各一个假 client ──
const defClient = new FakeWecomClient();
const defT = createWecomTransport({ client: defClient.asClient(), cfg, log });
const fakeWs = (client: FakeWecomClient) => {
  const w = { client: client.asClient(), ready: new Promise<void>(() => undefined), reconnect: () => undefined, shutdown: async () => { w.shut++; }, status: () => ({ phase: "authenticated", authenticated: true, reconnectAttempts: 0 }), shut: 0 };
  return w as unknown as DaemonWs & { shut: number };
};
const clients: Record<string, FakeWecomClient> = {};
const wss: Record<string, ReturnType<typeof fakeWs>> = {};
const mkNamed = (name: string, rejectReady?: Error) => {
  const c = new FakeWecomClient(); clients[name] = c;
  const n = createNamedWecom(name, { botId: `aib${name.toUpperCase()}`, secret: "s", websocketUrl: "wss://x.invalid" }, {
    cfg, log, startWs: () => { const w = fakeWs(c); wss[name] = w; if (rejectReady) (w as { ready: Promise<void> }).ready = Promise.reject(rejectReady); return w; },
  });
  return n;
};
const b2 = mkNamed("b2"), b3 = mkNamed("b3");
const reg = createTransportRegistry();
for (const t of [defT, b2.transport, b3.transport]) reg.register(t);
assert.equal(defT.account, undefined, "默认企微不盖 account"); assert.equal(b2.transport.account, "b2");
assert.deepEqual(Object.keys(reg.status()).sort(), ["wecom", "wecom#b2", "wecom#b3"]);

// 3a. of(room) 专测: 带 @ 前缀却无实例 → undefined, 不兜底默认企微
assert.equal(reg.of("chat:wrA"), defT, "默认企微 id 仍落默认实例");
assert.equal(reg.of("user:alice"), defT); assert.equal(reg.of("topic:T1/P1"), defT);
assert.equal(reg.of("wecom@b2:chat:wrA"), b2.transport); assert.equal(reg.of("wecom@b3:user:alice"), b3.transport);
assert.equal(reg.of("wecom@nobody:chat:wrA"), undefined, "命名企微账号不存在 → undefined (不能静默发进默认 bot)");
assert.equal(reg.of("feishu@nobody:chat:oc_1"), undefined);
assert.equal(reg.of("dm:w000000000001|w000000000002"), undefined);
{
  const only = createTransportRegistry(); only.register(defT);
  assert.equal(only.of("wecom@b2:chat:wrA"), undefined, "没配命名企微时, 带前缀的 room 不落默认 bot");
  assert.equal((await only.send("wecom@b2:chat:wrA", { md: "x" })).ok, false);
  assert.equal(defClient.sent.length, 0, "默认 bot 一条都没发出");
}
// owns 互斥
assert.equal(defT.owns("wecom@b2:chat:wrA"), false); assert.equal(b2.transport.owns("chat:wrA"), false); assert.equal(b2.transport.owns("wecom@b3:chat:wrA"), false); assert.equal(b2.transport.owns("feishu@b2:chat:wrA"), false);
// 命名实例不支持频道 / topic / 线程
assert.equal(b2.transport.caps.threads, false); assert.equal(b2.transport.caps.createThread, false); assert.equal(b2.transport.caps.history, false); assert.equal(defT.caps.threads, true);
assert.equal(b2.transport.addrOf("wecom@b2:topic:T/P"), undefined, "命名实例没有 topic room");
assert.deepEqual(b2.transport.addrOf("wecom@b2:chat:wrA"), { kind: "group", chat: "wrA" }); assert.deepEqual(b2.transport.addrOf("wecom@b2:user:alice"), { kind: "direct", chat: "alice" });
assert.deepEqual(b2.transport.addrOf("wecom@b2:bob"), { kind: "direct", chat: "bob" }, "裸人 id (approvers 去处) = 单聊");
assert.equal(b2.transport.roomOf({ kind: "group", chat: "wrA" }), "wecom@b2:chat:wrA"); assert.equal(defT.roomOf({ kind: "group", chat: "wrA" }), "chat:wrA");

// 3b. 出站各走各的 client
await reg.send("wecom@b2:chat:wrA", { md: "来自 b2" }); await reg.send("wecom@b3:user:alice", { md: "来自 b3" }); await reg.send("chat:wrA", { md: "来自默认" });
assert.deepEqual(clients.b2!.sent.map((s) => [s.chat, s.body.markdown.content]), [["wrA", "来自 b2"]]);
assert.deepEqual(clients.b3!.sent.map((s) => [s.chat, s.body.markdown.content]), [["alice", "来自 b3"]]);
assert.deepEqual(defClient.sent.map((s) => [s.chat, s.body.markdown.content]), [["wrA", "来自默认"]]);
// 命名实例连接断开: 只它 ws_disconnected, 别的照常
clients.b3!.isConnected = false;
assert.equal((await reg.send("wecom@b3:chat:wrZ", { md: "x" })).retryable, true); assert.equal((await reg.send("wecom@b2:chat:wrA", { md: "还在" })).ok, true);
clients.b3!.isConnected = true;

// ── 4. 入站: HumanLine 盖 account + 带前缀的人 id + 本 bot 的 @ 判定; 卡片点击带 account, 改卡回到原 bot ──
const lines: HumanLine[] = [], actions: CardAction[] = [], life: Array<{ transport: string; account?: string; state: string }> = [];
const sink: InboundSink = { message: (l) => lines.push(l), action: (a) => actions.push(a), lifecycle: (e) => { life.push(e); detach(e); } };
const detach = detachOnFatal(reg, log);
await reg.start(sink);
let seq = 0;
const textFrame = (text: string, chat: { group?: string; user: string }, over: Record<string, unknown> = {}): any => ({
  cmd: "aibot_msg_callback", headers: { req_id: `r${++seq}` },
  body: { msgid: `m${++seq}`, ...(chat.group ? { chatid: chat.group, chattype: "group" } : { chattype: "single" }), from: { userid: chat.user }, msgtype: "text", text: { content: text }, ...over },
});
clients.b2!.emit("message", textFrame("你好 b2", { user: "bob" }));
clients.b2!.emit("message", textFrame("@aibB2 群里 @我", { group: "wrG", user: "bob" }));
defClient.emit("message", textFrame("你好 默认", { user: "alice" }));
assert.equal(lines.length, 3);
{
  const [dm, grp, d] = lines as [HumanLine, HumanLine, HumanLine];
  assert.equal(dm.account, "b2"); assert.equal(dm.sender.id, "wecom@b2:bob"); assert.equal(dm.handle?.account, "b2"); assert.equal(dm.isDm, true);
  assert.equal(reg.roomOfLine(dm), "wecom@b2:user:bob"); assert.equal(reg.roomOfLine(grp), "wecom@b2:chat:wrG", "群 room 带前缀, 与默认 bot 的 chat:wrG 分家");
  assert.equal(grp.mentionsBot, true, "@ 判定用本实例 botId");
  assert.equal(d.account, undefined); assert.equal(d.sender.id, "alice", "默认 bot 的人 id 一字不变"); assert.equal(d.handle?.account, undefined); assert.equal(reg.roomOfLine(d), "user:alice");
}
const card: Card = { id: "card-9", title: "审批", body: "x", buttons: [{ key: "allow", label: "允许", tone: "primary" }] } as never;
const port = cardPortOfRegistry(reg);
assert.equal((await port.sendCard("wecom@b2:user:bob", card)).ok, true);
assert.equal(clients.b2!.sent.filter((s) => s.body.msgtype === "template_card").length, 1); assert.equal(defClient.sent.filter((s) => s.body.msgtype === "template_card").length, 0, "卡发在 b2 上, 不在默认 bot");
const click = (user: string): any => ({ cmd: "aibot_event_callback", headers: { req_id: `ck${++seq}` }, body: { msgid: `m${++seq}`, chattype: "single", from: { userid: user }, msgtype: "event", event: { eventtype: "template_card_event", template_card_event: { event_key: "allow", task_id: "card-9" } } } });
clients.b2!.emit("event.template_card_event", click("bob"));
const act = actions.at(-1)!;
assert.equal(act.account, "b2"); assert.equal(act.actor, "wecom@b2:bob", "点击人带命名空间 (approvers 按实例前缀比)"); assert.equal(act.handle.account, "b2");
assert.equal(await port.updateCard(act, { ...card, title: "已允许" }), true, "改卡回到 b2");
assert.equal(clients.b2!.updates.length, 1); assert.equal(defClient.updates.length, 0); assert.equal(clients.b3!.updates.length, 0, "只有原 bot 的连接改了卡");
// 句柄签给 b2, 拿去默认实例 / b3 改卡: 一律拒 (点击帧只在收到它的连接上有效)
assert.equal(await defT.updateCard(act, card), false); assert.equal(await b3.transport.updateCard(act, card), false);
assert.equal(await port.updateCard({ ...act, account: undefined }, card), false, "按默认实例找 = 找不到, 不串号");
assert.equal(clients.b2!.updates.length, 1);
// 默认 bot 的点击: 无 account, 改卡走默认 client
defClient.emit("event.template_card_event", click("alice"));
const dact = actions.at(-1)!; assert.equal(dact.account, undefined); assert.equal(dact.actor, "alice");
assert.equal(await port.updateCard(dact, card), true); assert.equal(defClient.updates.length, 1);

// ── 5. fatal 只摘该实例 ──
const before = { def: defClient.listenerCount("message"), b3: clients.b3!.listenerCount("message") };
clients.b2!.emit("error", new WSAuthFailureError("auth failed"));
await new Promise((r) => setTimeout(r, 20));
assert.ok(life.some((e) => e.transport === "wecom" && e.account === "b2" && e.state === "fatal"), "lifecycle fatal 带 account");
assert.equal(wss.b2!.shut, 1, "b2 的连接被关"); assert.equal(wss.b3!.shut, 0, "b3 不动"); assert.equal(clients.b2!.listenerCount("message"), 0, "b2 的订阅被摘");
assert.equal(defClient.listenerCount("message"), before.def); assert.equal(clients.b3!.listenerCount("message"), before.b3);
assert.equal(reg.byKey("wecom#b3")?.status().up, true); assert.equal(reg.byKey("wecom")?.status().up, true);
assert.equal(reg.byKey("wecom#b2")?.status().up, false);
// 默认 bot 的 fatal 不归 detachOnFatal 管 (它走 index.ts 的 ws.ready → fatalExit 老路径)
defClient.emit("error", new WSAuthFailureError("default auth failed")); await new Promise((r) => setTimeout(r, 20));
assert.equal(defClient.listenerCount("message"), before.def, "默认实例不被这条路径摘掉");
// 命名实例 ws.ready 拒绝不外抛 (没人 await 它): 若吞不掉, 这里会是 unhandled rejection
{
  let unhandled = 0; const h = (): void => { unhandled++; }; process.on("unhandledRejection", h);
  mkNamed("b4", new WSAuthFailureError("boom")); await new Promise((r) => setTimeout(r, 30)); process.off("unhandledRejection", h);
  assert.equal(unhandled, 0, "命名实例 ws.ready reject 被吞并记日志, 不拖垮进程");
}

// ── 6. /status: 命名企微按实例报, 默认 bot 没配时它们仍是 configured ──
{
  const v = endpointViews(reg.status(), { wecom: false, weixin: false });
  assert.equal(v["wecom"]!.configured, false); assert.equal(v["wecom#b3"]!.configured, true); assert.equal(v["wecom#b3"]!.up, true);
}

// ── 7. 同群先到先得 (真 inbound 路由 + 真账本): 默认 bot 与两个命名 bot 在同一个企业群里 ──
{
  const store = openRoomStore(join(ROOT, "rooms"));
  store.ensure("wecom@b2:chat:wrG", { at: 100, kind: "wecom-group", by: DAEMON }); // b2 最早建了 wrG 的 room → b2 是主人
  assert.equal(chatOwnerIn(store, "chat:wrG"), "b2"); assert.equal(chatOwnerIn(store, "chat:wrOther"), undefined);
  const wiz = bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
  wiz.upsert("user:alice", { identity: "user:alice", name: "gsw", description: "x", kind: "global-steward", bornAt: 1 });
  const guideCalls: string[] = [];
  const bridge = {
    hasMirrorTarget: () => false, isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }), sessionInfo: () => undefined,
    getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }), newSession: async () => ({ ok: true }), dispatch: async () => undefined,
    armCharter: () => undefined, chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }), killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
  };
  const streamed: string[] = []; // 默认 bot 的回话仍走入站帧的流 (client.replyStream), 一字不变
  const routerClient = Object.assign(new EventEmitter(), { replyStream: async (_f: unknown, _id: string, text: string) => { streamed.push(text); return {}; }, downloadFile: async () => { throw new Error("x"); } });
  // 全新的 registry + 三个全新实例 (上面的 b2 已被 fatal 摘掉)
  const dc = new FakeWecomClient(), c2 = new FakeWecomClient(), c3 = new FakeWecomClient();
  const cfg2 = mkCfg({ wrc: { allowFrom: ["user:alice", "user:bob"], mirror: { inboxDir: join(ROOT, "inbox") } }, transports: { accounts: {
    b2: { kind: "wecom", botId: "aibB2", secret: "s", allowFrom: ["wecom@b2:bob"] }, b3: { kind: "wecom", botId: "aibB3", secret: "s", allowFrom: ["wecom@b3:bob"] } } } });
  const r2 = createTransportRegistry();
  const dt = createWecomTransport({ client: dc.asClient(), cfg: cfg2, log });
  const t2 = createWecomTransport({ client: c2.asClient(), cfg: cfg2, log, account: "b2", botId: "aibB2" });
  const t3 = createWecomTransport({ client: c3.asClient(), cfg: cfg2, log, account: "b3", botId: "aibB3" });
  for (const t of [dt, t2, t3]) r2.register(t);
  const rport = installInboundRouter(routerClient as never, cfg2, log, bridge as never, join(ROOT, "unused.jsonc"),
    (<T>(write: () => T) => ({ r: write(), note: Promise.resolve("") })) as never, {
      viaSink: true, transports: r2, chatOwnerOf: (k) => chatOwnerIn(store, k),
      guideInbound: async (a: { base: string }) => { guideCalls.push(a.base); return { ok: true }; }, sourceRoute: () => undefined,
    } as never);
  await r2.start({ message: (l) => rport.message(l), action: () => undefined, lifecycle: () => undefined });
  const settle = () => new Promise((r) => setTimeout(r, 80));
  const said = (c: FakeWecomClient): string[] => c.sent.flatMap((s) => (s.body.markdown ? [s.body.markdown.content as string] : []));

  // 主人 b2 (bob 在 b2 实例名单里): 放行; room 带前缀
  c2.emit("message", textFrame("@aibB2 主人说话", { group: "wrG", user: "bob" })); await settle();
  assert.deepEqual(guideCalls, ["wecom@b2:chat:wrG"], "命名 bot 的群 base 带命名空间");
  // 默认 bot (alice 在全局名单) 与 b3 在同一个群发话 → 丢弃, 各提示一次
  dc.emit("message", textFrame("默认 bot 也来凑", { group: "wrG", user: "alice" }));
  dc.emit("message", textFrame("默认 bot 第二句", { group: "wrG", user: "alice" }));
  c3.emit("message", textFrame("@aibB3 b3 来凑", { group: "wrG", user: "bob" })); await settle();
  assert.equal(guideCalls.length, 1, "非主人的人话不落账 / 不进引导");
  assert.equal(said(dc).filter((t) => t.includes("已由 bot 企微·b2 接待")).length, 1, "默认 bot 只被提示一次");
  assert.equal(said(c3).filter((t) => t.includes("已由 bot 企微·b2 接待")).length, 1);
  assert.equal(said(c2).filter((t) => t.includes("接待")).length, 0, "主人不被提示");
  // 没有主人的群 wrFree: 默认 bot 先到先得; b3 随后在同群发话被挡
  dc.emit("message", textFrame("默认先来", { group: "wrFree", user: "alice" })); await settle();
  assert.deepEqual(guideCalls.slice(1), ["chat:wrFree"], "默认 bot 的群 id 仍无前缀");
  c3.emit("message", textFrame("@aibB3 后到", { group: "wrFree", user: "bob" })); await settle();
  assert.equal(guideCalls.length, 2); assert.equal(said(c3).filter((t) => t.includes("已由 bot 企微 接待")).length, 1);
  // 单聊不争: 同一个人私聊两个 bot = 两个 room
  c2.emit("message", textFrame("/help", { user: "bob" })); c3.emit("message", textFrame("/help", { user: "bob" })); dc.emit("message", textFrame("/help", { user: "bob" })); await settle();
  assert.ok(said(c2).some((t) => t.includes("corps 命令")) && said(c3).some((t) => t.includes("corps 命令")), "命名 bot 的答复经各自的连接 (registry.send)");
  assert.ok(streamed.some((t) => t.includes("corps 命令")) && !said(dc).some((t) => t.includes("corps 命令")), "默认 bot 仍走入站帧的流, 没改路径");
  // 准入按实例: carol 不在任何名单 → b2 上被拒, 且提示里给的是带 b2 前缀的 id
  c2.emit("message", textFrame("hi", { user: "carol" })); await settle();
  assert.ok(said(c2).some((t) => t.includes("未授权") && t.includes("wecom@b2:carol")));
  await r2.stop();
}
await reg.stop();
console.log("wecom-multi.test.ts ok");
