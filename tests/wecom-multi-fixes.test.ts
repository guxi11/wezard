// 多企微 bot 审查修复 (S1 S2 N1 N2 N4 N5 N7 N8): 假 WSClient / 假传输。运行: npx tsx tests/wecom-multi-fixes.test.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import pino from "pino";
import { ConfigSchema, type Config } from "../shared/config.js";
import { chatOwner } from "../shared/chat-owner.js";
import { chatOwnerIn } from "../shared/chat-owner.js";
import type { Card } from "../shared/transport.js";
import { makeCardHandler } from "../daemon/ask.js";
import { approverAllowed, principalOf } from "../daemon/card-port.js";
import { installInboundRouter } from "../daemon/inbound.js";
import { getLastResponse } from "../daemon/last-response.js";
import { chatOutboundMiddleware, deliverToChat, makeMessageHandler, routeRegistryMedia } from "../daemon/outbound.js";
import { openRoomStore } from "../daemon/rooms.js";
import { createTransportRegistry, isDetached } from "../daemon/transports.js";
import { createWecomTransport } from "../daemon/transport/wecom/index.js";
import { planNamedWecom, reconnectLive } from "../daemon/wecom-accounts.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";
import { DAEMON } from "../shared/room.js";
import { createFakeTransport } from "./support/fake-transport.js";
import { FakeWecomClient } from "./support/fake-wecom-client.js";

const log = pino({ level: "silent" });
const ROOT = mkdtempSync(join(tmpdir(), "wecom-multi-fixes-"));
const mkCfg = (over: Record<string, unknown> = {}): Config =>
  ConfigSchema.parse({
    bot: { botId: "aibDEF", secret: "sd" }, daemon: { stateDir: join(ROOT, "state") },
    wrc: { allowFrom: ["user:alice"], mirror: { inboxDir: join(ROOT, "inbox") } }, defaultChat: "user:alice",
    transports: { accounts: { b2: { kind: "wecom", botId: "aibB2", secret: "s2", allowFrom: ["wecom@b2:bob"] }, b3: { kind: "wecom", botId: "aibB3", secret: "s3", allowFrom: ["wecom@b3:bob"] } } },
    ...over,
  });
const cfg = mkCfg();
let seq = 0;
const textFrame = (text: string, chat: { group?: string; user: string }): any => ({
  cmd: "aibot_msg_callback", headers: { req_id: `r${++seq}` },
  body: { msgid: `m${++seq}`, ...(chat.group ? { chatid: chat.group, chattype: "group" } : { chattype: "single" }), from: { userid: chat.user }, msgtype: "text", text: { content: text } },
});
const settle = (ms = 80): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** 带可控阶段的假 ws: 命名实例的「被摘」判据 (status().phase) 与真 DaemonWs 同形。 */
const fakeWs = (phase = "authenticated") => {
  const st = { phase, reconnects: 0 };
  return { st, ws: { status: () => ({ phase: st.phase, authenticated: st.phase === "authenticated", reconnectAttempts: 0 }) as never, shutdown: async () => { st.phase = "stopped"; }, reconnect: () => { st.reconnects++; } } };
};
const call = async (h: (req: never, res: never) => Promise<void>, body: unknown): Promise<{ status: number; body: any }> => {
  const out = { status: 0, body: undefined as unknown };
  const res = { statusCode: 0, setHeader: () => undefined, end(s: string) { out.status = this.statusCode; out.body = JSON.parse(s); } };
  await h(Readable.from([Buffer.from(JSON.stringify(body))]) as never, res as never);
  return out as { status: number; body: any };
};

// ── S1: 带命名空间却没人认领的 room 绝不退回默认 client ──
{
  const dc = new FakeWecomClient(), c2 = new FakeWecomClient();
  const reg = createTransportRegistry();
  reg.register(createWecomTransport({ client: dc.asClient(), cfg, log }));
  reg.register(createWecomTransport({ client: c2.asClient(), cfg, log, account: "b2", botId: "aibB2" }));
  const msg = makeMessageHandler(dc.asClient(), log, reg) as never;
  // old 账号已被删: 老账本 / 老 target 里的 `wecom@old:alice` 不能被剥成 `alice` 私聊默认 bot 里的 alice
  for (const chat of ["wecom@old:user:alice", "wecom@old:alice", "wecom@old:chat:wr1", "feishu@gone:chat:oc_x"]) {
    const r = await call(msg, { chat, text: "hi" });
    assert.equal(r.status, 404, `${chat} → 404`); assert.match(r.body.error, /未配置或未连接/);
  }
  const rc = await call(makeCardHandler(dc.asClient(), log) as never, { chat: "wecom@old:user:alice", card: { card_type: "text_notice" } });
  assert.equal(rc.status, 404); assert.match(rc.body.error, /wecom@old/);
  assert.equal(await deliverToChat(dc.asClient(), "wecom@old:user:alice#slot", "x", log), false);
  assert.equal(dc.sent.length, 0, "默认 client 零调用"); assert.equal(c2.sent.length, 0);
  // 回归: 命名实例在 → 经它自己的连接; 默认 bot 的老形态不变
  assert.equal((await call(msg, { chat: "wecom@b2:user:alice", text: "to b2" })).status, 200);
  assert.deepEqual(c2.sent.map((s) => s.chat), ["alice"]); assert.equal(dc.sent.length, 0);
  assert.equal((await call(msg, { chat: "user:alice", text: "to default" })).status, 200);
  assert.deepEqual(dc.sent.map((s) => s.chat), ["alice"]);
  assert.equal(await deliverToChat(dc.asClient(), "user:bob", "x", log), true, "默认企微 deliverToChat 不受影响");
}

// ── S2: 主人实例被删 / 被摘 → 让出主人位, 当前 bot 照常接待并重新落主 ──
{
  const store = openRoomStore(join(ROOT, "rooms"));
  store.ensure("wecom@b2:chat:wrG", { at: 100, kind: "wecom-group", by: DAEMON }); // b2 最早建了 wrG
  const alive = (a: string) => a !== "b2";
  assert.equal(chatOwnerIn(store, "chat:wrG"), "b2"); assert.equal(chatOwnerIn(store, "chat:wrG", alive), undefined, "alive 过滤后没有主人");
  assert.equal(chatOwner([{ id: "wecom@b2:chat:wrG", openedAt: 1 }, { id: "wecom@b3:chat:wrG", openedAt: 2 }], "chat:wrG", alive), "b3", "次早的活实例接任");
  const wiz = bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
  wiz.upsert("user:alice", { identity: "user:alice", name: "gsw", description: "x", kind: "global-steward", bornAt: 1 });
  const guide: string[] = [];
  const bridge = {
    hasMirrorTarget: () => false, isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }), sessionInfo: () => undefined,
    getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }), newSession: async () => ({ ok: true }), dispatch: async () => undefined,
    armCharter: () => undefined, chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }), killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
  };
  const routerClient = Object.assign(new EventEmitter(), { replyStream: async () => ({}), downloadFile: async () => { throw new Error("x"); } });
  const mkRig = (named: Array<[string, ReturnType<typeof fakeWs>]>) => {
    const reg = createTransportRegistry();
    const dc = new FakeWecomClient();
    reg.register(createWecomTransport({ client: dc.asClient(), cfg, log }));
    const clients = Object.fromEntries(named.map(([n, w]) => {
      const c = new FakeWecomClient();
      reg.register(createWecomTransport({ client: c.asClient(), cfg, log, account: n, botId: `aib${n}`, ws: w.ws }));
      return [n, c];
    }));
    const port = installInboundRouter(routerClient as never, cfg, log, bridge as never, join(ROOT, "unused.jsonc"),
      (<T>(write: () => T) => ({ r: write(), note: Promise.resolve("") })) as never, {
        viaSink: true, transports: reg, chatOwnerOf: (k, a) => chatOwnerIn(store, k, a),
        guideInbound: async (a: { base: string }) => { guide.push(a.base); return { ok: true }; }, sourceRoute: () => undefined,
      } as never);
    return { reg, dc, clients, port };
  };
  const said = (c: FakeWecomClient): string[] => c.sent.flatMap((s) => (s.body.markdown ? [s.body.markdown.content as string] : []));

  // (a) b2 活着: 默认 bot 在 wrG 被挡 (旧行为, 回归)
  const w2 = fakeWs();
  const a = mkRig([["b2", w2], ["b3", fakeWs()]]);
  await a.reg.start({ message: (l) => a.port.message(l), action: () => undefined, lifecycle: () => undefined });
  a.dc.emit("message", textFrame("默认 bot 来", { group: "wrG", user: "alice" })); await settle();
  assert.deepEqual(guide, [], "主人 b2 在 → 默认 bot 被挡");
  // (b) b2 被摘 (认证失败 / 被踢 / 已停: 终态 ws 阶段) → 默认 bot 在同群正常接待, 并重新落主 (每个阶段一套全新的进程内占位)
  for (const phase of ["stopped", "failed", "kicked"]) {
    guide.length = 0;
    const b = mkRig([["b2", fakeWs(phase)], ["b3", fakeWs()]]);
    assert.equal(isDetached(b.reg.byId("wecom", "b2")), true);
    await b.reg.start({ message: (l) => b.port.message(l), action: () => undefined, lifecycle: () => undefined });
    b.dc.emit("message", textFrame("默认 bot 来", { group: "wrG", user: "alice" })); await settle();
    assert.deepEqual(guide, ["chat:wrG"], `b2 ${phase} → 默认 bot 正常接待`);
    // 重新落主: 同群后到的 b3 (在名单里) 被挡, 且提示的主人是默认 bot
    b.clients.b3!.emit("message", textFrame("@aibb3 后到", { group: "wrG", user: "bob" })); await settle();
    assert.deepEqual(guide, ["chat:wrG"], "b3 因默认 bot 先落主而被挡");
    assert.ok(said(b.clients.b3!).some((t) => t.includes("已由 bot 企微 接待")), "提示的主人是默认 bot, 不再是被摘的 b2");
    await b.reg.stop();
  }
  // (c) b2 已从 registry 里被删 / 被拒 (账号不在): 同样让出
  guide.length = 0;
  const c = mkRig([["b3", fakeWs()]]);
  await c.reg.start({ message: (l) => c.port.message(l), action: () => undefined, lifecycle: () => undefined });
  c.dc.emit("message", textFrame("默认 bot 来", { group: "wrG", user: "alice" })); await settle();
  assert.deepEqual(guide, ["chat:wrG"], "主人实例不在 registry → 视为无主, 默认 bot 照常回话");
  await c.reg.stop();
}

// ── N1: last-response 键保留命名空间 (两个 bot 的同名 userid 不互相覆盖; 命名飞书的写 / 读键一致) ──
{
  const reg = createTransportRegistry();
  const dc = new FakeWecomClient(), c2 = new FakeWecomClient(), c3 = new FakeWecomClient();
  reg.register(createWecomTransport({ client: dc.asClient(), cfg, log }));
  reg.register(createWecomTransport({ client: c2.asClient(), cfg, log, account: "b2", botId: "aibB2" }));
  reg.register(createWecomTransport({ client: c3.asClient(), cfg, log, account: "b3", botId: "aibB3" }));
  const sales = createFakeTransport({ id: "feishu", account: "sales" });
  reg.register(sales.transport);
  reg.use(chatOutboundMiddleware({ policy: () => undefined, up: () => true, waitMs: 50 }));
  await reg.send("wecom@b2:user:bob", { md: "来自 b2 的答复" });
  await reg.send("wecom@b3:user:bob", { md: "来自 b3 的答复" });
  await reg.send("user:bob", { md: "来自默认 bot 的答复" });
  assert.equal(getLastResponse("wecom@b2:user:bob"), "来自 b2 的答复");
  assert.equal(getLastResponse("wecom@b3:user:bob"), "来自 b3 的答复", "同 userid 不同 bot 不互相覆盖");
  assert.equal(getLastResponse("user:bob"), "来自默认 bot 的答复", "默认企微仍是裸 id 键, 读侧一字不变");
  assert.equal(getLastResponse("bob"), "来自默认 bot 的答复");
  // 命名飞书: 写侧原先记 `oc_x`、读侧查 `chat:oc_x` 对不上 (引用去重永远 miss); 现在同一个键
  await reg.send("feishu@sales:chat:oc_x", { md: "飞书 sales 的答复" });
  assert.equal(getLastResponse("feishu@sales:chat:oc_x"), "飞书 sales 的答复", "命名飞书写 / 读键一致 (回归)");
}

// ── N2: approvers 名单的写法 —— 命名企微 `wecom@b2:user:x` ≡ `wecom@b2:x` (点击人形), 与默认 bot 的 `user:x` ≡ `wecom:x` 对称 ──
{
  assert.equal(principalOf("wecom@b2:user:alice"), "wecom@b2:alice");
  assert.equal(principalOf("wecom@b2:alice"), "wecom@b2:alice");
  assert.equal(principalOf("wecom@b2:chat:wrX"), undefined, "群是发卡去处, 不是人");
  assert.equal(principalOf("user:alice"), "wecom:alice"); assert.equal(principalOf("alice"), "wecom:alice"); // 默认 bot 不变
  assert.equal(principalOf("feishu@sales:ou_x"), "feishu@sales:ou_x");
  assert.equal(approverAllowed(["wecom@b2:user:alice"], "wecom@b2:alice"), true);
  assert.equal(approverAllowed(["wecom@b2:bob"], "wecom@b2:alice"), false);
  assert.equal(approverAllowed(["alice", "user:alice"], "wecom@b2:alice"), false, "全局裸 id 永远对不上命名实例的点击人 (文档要写清)");
  assert.equal(approverAllowed(["alice"], "alice"), true);
}

// ── N4 / N5: 被摘的命名实例 —— 切网不再重连, 出站立即失败 ──
{
  const live = fakeWs("authenticated"), dead = fakeWs("failed"), kicked = fakeWs("kicked"), stopped = fakeWs("stopped"), reconnecting = fakeWs("reconnecting");
  assert.equal(reconnectLive([live.ws, dead.ws, kicked.ws, stopped.ws, reconnecting.ws] as never, "net"), 2);
  assert.deepEqual([live, dead, kicked, stopped, reconnecting].map((x) => x.st.reconnects), [1, 0, 0, 0, 1]);

  const reg = createTransportRegistry();
  const dc = new FakeWecomClient(), c2 = new FakeWecomClient(), c3 = new FakeWecomClient();
  const w2 = fakeWs("authenticated"), w3 = fakeWs("reconnecting");
  reg.register(createWecomTransport({ client: dc.asClient(), cfg, log }));
  reg.register(createWecomTransport({ client: c2.asClient(), cfg, log, account: "b2", botId: "aibB2", ws: w2.ws }));
  reg.register(createWecomTransport({ client: c3.asClient(), cfg, log, account: "b3", botId: "aibB3", ws: w3.ws }));
  reg.use(chatOutboundMiddleware({
    policy: () => undefined, waitMs: 3000,
    up: (ctx) => (ctx?.account ? reg.byId("wecom", ctx.account)?.status().up ?? false : dc.isConnected),
    detached: (ctx) => !!ctx.account && ctx.transport === "wecom" && isDetached(reg.byId("wecom", ctx.account)),
  }));
  // b2 被摘 (连接也断了): 立即失败, 不等 3s, 且不可重试
  w2.st.phase = "stopped"; c2.isConnected = false;
  let t0 = Date.now();
  const r = await reg.send("wecom@b2:user:bob", { md: "发给被摘的" });
  assert.equal(r.ok, false); assert.equal(r.reason, "account_detached"); assert.equal(r.retryable, false);
  assert.ok(Date.now() - t0 < 1000, `被摘实例出站立即失败 (${Date.now() - t0}ms)`);
  const rc = await reg.sendCard("wecom@b2:user:bob", { id: "c", title: "t" } as Card);
  assert.equal(rc.ok, false); assert.equal(rc.reason, "account_detached");
  // b3 只是在重连 (没被摘): 仍是「等重连」的可重试失败 (等到上限才失败), 与摘除区分开
  c3.isConnected = false; t0 = Date.now();
  const r3 = await reg.send("wecom@b3:user:bob", { md: "发给重连中的" });
  assert.equal(r3.ok, false); assert.equal(r3.reason, "ws_disconnected"); assert.equal(r3.retryable, true);
  assert.ok(Date.now() - t0 >= 2500, "重连中的实例仍按旧语义等连接");
}

// ── N7: 命名企微的 send_file 预检按企微上限 (大小 / 类型), 飞书走通用校验 ──
{
  const big = join(ROOT, "big.bin"); writeFileSync(big, "x"); truncateSync(big, 21 * 1024 * 1024);
  const small = join(ROOT, "ok.txt"); writeFileSync(small, "hello world");
  const reg = createTransportRegistry();
  const dc = new FakeWecomClient(), c2 = new FakeWecomClient();
  reg.register(createWecomTransport({ client: dc.asClient(), cfg, log }));
  reg.register(createWecomTransport({ client: c2.asClient(), cfg, log, account: "b2", botId: "aibB2" }));
  const sales = createFakeTransport({ id: "feishu", account: "sales" }); reg.register(sales.transport);
  const inner = { send: async () => ({ ok: true as const, kind: "file" as const, name: "x", bytes: 1 }), plan: () => ({ ok: true as const, kind: "file" as const, name: "x", bytes: 1 }) };
  const media = routeRegistryMedia(reg, inner);
  const p = media.plan("wecom@b2:user:bob", { path: big });
  assert.equal(p.ok, false); assert.match((p as { reason: string }).reason, /上限 20\.0MB/, "命名企微超 20MB 当场拒 (预检, 不等上传)");
  assert.equal((await media.send("wecom@b2:user:bob", { path: big })).ok, false); assert.equal(c2.sent.length, 0);
  assert.equal(media.plan("wecom@b2:user:bob", { path: small }).ok, true);
  assert.equal(media.plan("feishu@sales:chat:oc_x", { path: big }).ok, true, "飞书不套企微上限 (各平台上限是适配器的事)");
  assert.equal(media.plan("user:bob", { path: big }).ok, true, "默认企微仍走 inner (它自己的预检)");
  const bad = media.plan("wecom@b2:user:bob", { path: small, kind: "image" });
  assert.equal(bad.ok, false, "类型与扩展名对不上也在预检拒掉");
}

// ── N8: botId 去重 trim ──
{
  const c = mkCfg({ transports: { accounts: { x1: { kind: "wecom", botId: " aibDEF ", secret: "s" }, x2: { kind: "wecom", botId: "aibN", secret: "s" }, x3: { kind: "wecom", botId: "aibN ", secret: "s" } } } });
  const plan = planNamedWecom(c);
  assert.deepEqual(plan.accounts.map(([n]) => n), ["x2"]);
  assert.deepEqual(plan.rejected.map(([n]) => n), ["x1", "x3"], "首尾空白不同也是同一个 bot");
}
console.log("wecom-multi-fixes.test.ts ok");
