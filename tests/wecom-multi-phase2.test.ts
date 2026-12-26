// 多企微 bot 阶段 2: 占位气泡 (句柄带 account, reload 后仍回原 bot) / 媒体收发 / 暗号认领 + 实例 allowFrom。
// 全部假 WSClient。运行: npx tsx tests/wecom-multi-phase2.test.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema, type Config } from "../shared/config.js";
import { loadJsonMap } from "../shared/json-map-store.js";
import type { HumanLine } from "../shared/transport.js";
import { chatOutboundMiddleware } from "../daemon/outbound.js";
import { getLastResponse } from "../daemon/last-response.js";
import { createBubbleTable, gcBubbles, type Bubble } from "../daemon/bubble-table.js";
import { createClaimGuard } from "../daemon/claim.js";
import { installInboundRouter } from "../daemon/inbound.js";
import { routeRegistryMedia } from "../daemon/outbound.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { createWecomTransport } from "../daemon/transport/wecom/index.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";
import { FakeWecomClient } from "./support/fake-wecom-client.js";

const log = pino({ level: "silent" });
const ROOT = mkdtempSync(join(tmpdir(), "wecom-multi2-"));
const mkCfg = (over: Record<string, unknown> = {}): Config =>
  ConfigSchema.parse({
    bot: { botId: "aibDEF", secret: "sd" }, daemon: { stateDir: join(ROOT, "state") },
    wrc: { allowFrom: ["user:alice"], mirror: { inboxDir: join(ROOT, "inbox") } }, defaultChat: "user:alice",
    transports: { accounts: { b2: { kind: "wecom", botId: "aibB2", secret: "s2" }, b3: { kind: "wecom", botId: "aibB3", secret: "s3", allowFrom: ["wecom@b3:bob"] } } },
    ...over,
  });
const cfg = mkCfg();
let seq = 0;
const textFrame = (text: string, chat: { group?: string; user: string }): any => ({
  cmd: "aibot_msg_callback", headers: { req_id: `r${++seq}` },
  body: { msgid: `m${++seq}`, ...(chat.group ? { chatid: chat.group, chattype: "group" } : { chattype: "single" }), from: { userid: chat.user }, msgtype: "text", text: { content: text } },
});
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 80));

const defC = new FakeWecomClient(), c2 = new FakeWecomClient(), c3 = new FakeWecomClient();
const defT = createWecomTransport({ client: defC.asClient(), cfg, log });
const t2 = createWecomTransport({ client: c2.asClient(), cfg, log, account: "b2", botId: "aibB2" });
const t3 = createWecomTransport({ client: c3.asClient(), cfg, log, account: "b3", botId: "aibB3" });
const reg = createTransportRegistry();
for (const t of [defT, t2, t3]) reg.register(t);
const lines: HumanLine[] = [];
await reg.start({ message: (l) => lines.push(l), action: () => undefined, lifecycle: () => undefined });

// ── 1. 占位气泡: 命名实例声明 hold (daemon 持句柄收口), 默认 bot 不声明 (走 frame 表, 老路径) ──
assert.equal(t2.caps.placeholder?.hold, true); assert.equal(defT.caps.placeholder?.hold, undefined);
c2.emit("message", textFrame("你好", { user: "bob" })); defC.emit("message", textFrame("你好默认", { user: "alice" }));
const [l2, ld] = lines as [HumanLine, HumanLine];
assert.equal(l2.handle?.account, "b2"); assert.equal(ld.handle?.account, undefined);

const bubbleFile = join(ROOT, "bubble-frames.json");
const mkTable = () => createBubbleTable({
  store: loadJsonMap<Bubble>(bubbleFile, (rows) => gcBubbles(rows, Date.now()), { strict: true }),
  coverFrame: async () => { throw new Error("命名 bot 的句柄不该走 frame 表"); },
  openCard: (h, md) => reg.byId(h.transport, h.account)?.placeholder?.open(h, md) ?? Promise.resolve(undefined),
  coverCard: (room, h, md) => reg.coverPlaceholder(room, h, { md }),
  closeCard: async (h) => { await reg.byId(h.transport, h.account)?.placeholder?.close(h); },
  rowOpen: () => true,
});
const t0 = mkTable();
t0.hang(l2.msgId, "wecom@b2:user:bob", "row1", l2.handle!, "⏳ 处理中…", Date.now() + 300_000);
await new Promise((r) => setTimeout(r, 30));
assert.equal(c2.streams.length, 1, "占位流开在 b2 的连接上"); assert.equal(c2.streams[0]!.finish, false); assert.equal(defC.streams.length, 0); assert.equal(c3.streams.length, 0);
const persisted = JSON.parse(readFileSync(bubbleFile, "utf8")) as Record<string, { handle: { account?: string; transport: string } }>;
assert.equal(persisted[l2.msgId]!.handle.account, "b2", "bubble-frames.json 的句柄项带 account"); assert.equal(persisted[l2.msgId]!.handle.transport, "wecom");
// reload: 新表读同一份文件, 盖卡仍回 b2 的连接, finish=true, stream id 不变
const t1 = mkTable();
assert.equal(await t1.cover(l2.msgId, "答复正文"), true);
assert.equal(c2.streams.length, 2); assert.deepEqual([c2.streams[1]!.finish, c2.streams[1]!.content, c2.streams[1]!.streamId], [true, "答复正文", l2.msgId]);
assert.equal(defC.streams.length, 0, "reload 后也没串到默认 bot"); assert.equal(c3.streams.length, 0);
assert.equal(await t1.cover(l2.msgId, "再盖一次"), false, "盖过就摘表");
// 句柄签给 b2, 却被交给别的实例 (默认 bot / b3): 适配器拒绝, 不会拿别的 bot 的连接去回这个 stream (stream id / 帧只在签出它的连接上有效)
assert.equal(await defT.placeholder!.open(l2.handle!, "x"), undefined, "默认 bot 不认 b2 的句柄");
assert.equal(await defT.placeholder!.cover(l2.handle!, "x"), false);
assert.equal(await t3.placeholder!.open(l2.handle!, "x"), undefined, "b3 不认 b2 的句柄");
assert.equal(defC.streams.length + c3.streams.length, 0);

// ── 2. 媒体: 出站走命名 bot 自己的连接; routeRegistryMedia 把命名企微当「别的传输」交给 registry.send; 入站下载走本 bot ──
const file = join(ROOT, "report.txt"); writeFileSync(file, "hello");
{
  const innerCalls: string[] = [];
  const inner = { send: async (t: string) => { innerCalls.push(t); return { ok: true as const, kind: "file" as const, name: "report.txt", bytes: 5 }; }, plan: () => ({ ok: true as const, kind: "file" as const, name: "report.txt", bytes: 5 }) };
  const media = routeRegistryMedia(reg, inner);
  const r = await media.send("wecom@b2:chat:wrM", { path: file });
  assert.equal(r.ok, true); assert.equal(innerCalls.length, 0, "命名企微不走绑死默认 client 的 inner");
  assert.deepEqual(c2.sent.filter((s) => s.body.msgtype === "media").map((s) => s.chat), ["wrM"], "文件经 b2 自己的连接上传 + 发出");
  assert.equal(defC.sent.filter((s) => s.body.msgtype === "media").length, 0);
  await media.send("chat:wrDefault", { path: file });
  assert.deepEqual(innerCalls, ["chat:wrDefault"], "默认企微仍走原来的 inner");
}
c2.downloads.set("https://cdn.invalid/p.png", { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), filename: "p.png" });
{
  const d = await t2.download({ kind: "image", ref: "https://cdn.invalid/p.png", data: { aeskey: "k", msgid: "mid1", index: 0 } });
  assert.equal(d.ok, true, d.ok ? "" : d.reason); assert.ok(d.ok && existsSync(d.path));
  assert.equal((await t3.download({ kind: "image", ref: "https://cdn.invalid/p.png", data: { aeskey: "k", msgid: "mid2" } })).ok, false, "别的 bot 的连接拿不到这份素材");
}

// ── 2b. 出站中间件 (footer / 空消息 gate / 记账 / 等连接) 对命名实例同样生效, 且按实例判连接、按 room 记「最后一条」(入站引用去重读它) ──
{
  const r = createTransportRegistry();
  const dc = new FakeWecomClient(), k2 = new FakeWecomClient();
  r.register(createWecomTransport({ client: dc.asClient(), cfg, log })); r.register(createWecomTransport({ client: k2.asClient(), cfg, log, account: "b2", botId: "aibB2" }));
  const policyCalls: string[] = [];
  r.use(chatOutboundMiddleware({
    policy: (chat, ctx) => { policyCalls.push(`${chat}|${ctx?.account ?? ""}|${ctx?.room ?? ""}`); return undefined; },
    up: (ctx) => (ctx?.account ? k2.isConnected : dc.isConnected), waitMs: 50, maxBytes: () => 2000,
  }));
  assert.equal((await r.send("wecom@b2:user:bob", { md: "   " })).reason?.includes("dropped"), true, "空消息 gate 对命名实例生效, 没发出");
  assert.equal(k2.sent.length, 0);
  assert.equal((await r.send("wecom@b2:user:bob", { md: "命名 bot 的答复" })).ok, true);
  assert.ok(policyCalls.includes("bob|b2|wecom@b2:user:bob"), "署名策略拿得到账号与 room");
  assert.equal(getLastResponse("wecom@b2:user:bob"), "命名 bot 的答复", "最后一条按 room 记");
  assert.equal(getLastResponse("user:bob"), undefined, "不串到默认 bot 同名 userid 的记录");
  // b2 断线时只有 b2 的出站在等 / 失败, 默认 bot 照发
  k2.isConnected = false;
  assert.equal((await r.send("wecom@b2:user:bob", { md: "断线中" })).ok, false);
  assert.equal((await r.send("user:bob", { md: "默认照发" })).ok, true);
  assert.equal(getLastResponse("bob"), "默认照发");
}

// ── 3. 暗号认领 + 实例 allowFrom: 每个命名 bot 各一条, 写进该实例的 allowFrom / defaultChat, 不动全局 ──
{
  const cfgC = mkCfg({ claim: { phrases: { "wecom#b2": "phrase-for-b2-aaaa", wecom: "phrase-for-default-bbbb" } } });
  const sourcePath = join(ROOT, "config.jsonc"); writeFileSync(sourcePath, "{}\n");
  const secretsFile = join(ROOT, "secrets.json"); writeFileSync(secretsFile, "{}\n");
  const claims = createClaimGuard(cfgC, { stateFile: join(ROOT, "claim-state.json"), secretsFile });
  assert.deepEqual(claims.armedKeys(), ["wecom#b2"], "b3 名单里有人 / 默认 bot 全局名单里有人 → 配置暗号只对 b2 有效 (allowWhenNonEmpty 关)");
  // ensurePhrases: 名单为空又没配暗号的实例各生成一条 (键 wecom#<名>)
  const cfgE = mkCfg({ transports: { accounts: { b2: { kind: "wecom", botId: "aibB2", secret: "s" }, b4: { kind: "wecom", botId: "aibB4", secret: "s" } } }, wrc: { allowFrom: [], mirror: { inboxDir: join(ROOT, "inbox") } } });
  const made = createClaimGuard(cfgE, { stateFile: join(ROOT, "claim-state-e.json"), secretsFile }).ensurePhrases([{ transport: "wecom" }, { transport: "wecom", account: "b2" }, { transport: "wecom", account: "b4" }]);
  assert.deepEqual(Object.keys(made).sort(), ["wecom", "wecom#b2", "wecom#b4"]);
  assert.ok(Object.keys(JSON.parse(readFileSync(secretsFile, "utf8")).claim.phrases).includes("wecom#b4"), "生成的暗号只落 secrets.json");

  const wiz = bindWizardStore(loadWizardStore(join(ROOT, "wizards2.json")));
  wiz.upsert("user:alice", { identity: "user:alice", name: "gsw", description: "x", kind: "global-steward", bornAt: 1 });
  const dispatched: Array<{ principal: string; channel?: string }> = [];
  const bridge = {
    hasMirrorTarget: () => false, isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }), sessionInfo: () => undefined,
    getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }), newSession: async () => ({ ok: true }), dispatch: async (a: { principal: string; channel?: string }) => { dispatched.push(a); },
    armCharter: () => undefined, chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }), killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
  };
  const rc = Object.assign(new EventEmitter(), { replyStream: async () => ({}), downloadFile: async () => { throw new Error("x"); } });
  const dC = new FakeWecomClient(), k2 = new FakeWecomClient(), k3 = new FakeWecomClient();
  const r2 = createTransportRegistry();
  for (const t of [createWecomTransport({ client: dC.asClient(), cfg: cfgC, log }), createWecomTransport({ client: k2.asClient(), cfg: cfgC, log, account: "b2", botId: "aibB2" }), createWecomTransport({ client: k3.asClient(), cfg: cfgC, log, account: "b3", botId: "aibB3" })]) r2.register(t);
  const port = installInboundRouter(rc as never, cfgC, log, bridge as never, sourcePath, (<T>(w: () => T) => ({ r: w(), note: Promise.resolve("") })) as never, {
    claims, viaSink: true, transports: r2, sourceRoute: () => undefined, guideInbound: async () => ({ ok: true }),
  } as never);
  await r2.start({ message: (l) => port.message(l), action: () => undefined, lifecycle: () => undefined });
  const said = (c: FakeWecomClient): string[] => c.sent.flatMap((s) => (s.body.markdown ? [s.body.markdown.content as string] : []));

  // b2 的暗号发给 b3 (别的实例): 不认领 → 走准入 → carol 不在 b3 名单, 被拒; 且没写进任何 allowFrom
  k3.emit("message", textFrame("phrase-for-b2-aaaa", { user: "carol" })); await settle();
  assert.ok(said(k3).some((t) => t.includes("未授权")), "别的实例的暗号无效");
  assert.deepEqual(cfgC.transports.accounts.b3!.allowFrom, ["wecom@b3:bob"]);
  // 群里发暗号不认 (全群都看见了)
  k2.emit("message", textFrame("@aibB2 phrase-for-b2-aaaa", { group: "wrG", user: "carol" })); await settle();
  assert.equal((cfgC.transports.accounts.b2 as { allowFrom?: string[] }).allowFrom, undefined, "群里贴暗号不认领");
  // 单聊里发 b2 的暗号 → 写进 b2 实例的 allowFrom (带前缀) 与 defaultChat, 全局名单 / defaultChat 不动
  k2.emit("message", textFrame("phrase-for-b2-aaaa", { user: "carol" })); await settle();
  const b2 = cfgC.transports.accounts.b2 as { allowFrom?: string[]; defaultChat?: string };
  assert.deepEqual(b2.allowFrom, ["wecom@b2:carol"]); assert.equal(b2.defaultChat, "wecom@b2:user:carol");
  assert.deepEqual(cfgC.wrc.allowFrom, ["user:alice"], "全局 allowFrom 不动"); assert.equal(cfgC.defaultChat, "user:alice", "全局 defaultChat 不动");
  const written = readFileSync(sourcePath, "utf8");
  assert.ok(written.includes("wecom@b2:carol") && written.includes('"b2"'), "落盘到 transports.accounts.b2");
  assert.ok(said(k2).some((t) => t.includes("已设为默认会话")), "回执经 b2 自己的连接");
  assert.equal(dC.sent.length + k3.sent.filter((s) => (s.body.markdown?.content ?? "").includes("默认会话")).length, 0);
  // 暗号用后即废; carol 现在在 b2 名单里, 能说话 (准入按 wecom@b2:carol)
  k2.emit("message", textFrame("phrase-for-b2-aaaa", { user: "dave" })); await settle();
  assert.deepEqual((cfgC.transports.accounts.b2 as { allowFrom?: string[] }).allowFrom, ["wecom@b2:carol"], "暗号只能用一次");
  const before = dispatched.length;
  k2.emit("message", textFrame("你好", { user: "carol" })); await settle();
  assert.deepEqual(dispatched.slice(before).map((d) => d.channel), ["wecom@b2:user:carol"], "认领后在 b2 上被放行, 会话键带 b2 前缀");
  // 全局名单里的 alice (默认 bot 的人) 在 b2 上不被放行: 老名单对命名账号不生效
  k2.emit("message", textFrame("hi", { user: "alice" })); await settle();
  assert.ok(said(k2).some((t) => t.includes("未授权") && t.includes("wecom@b2:alice")));
  await r2.stop();
}
await reg.stop();
console.log("wecom-multi-phase2.test.ts ok");
