// P2-integrate: 非企微传输的入站经 registry sink 进 inbound —— 翻成同形帧、同一套 gate / route、回话与下载走传输、dispatch 带 HumanLine.handle。
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import type { HumanLine, Transport } from "../shared/transport.js";
import { installInboundRouter } from "../daemon/inbound.js";
import { framesOfLine } from "../daemon/transport/line-frame.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";

const line = (over: Partial<HumanLine> = {}): HumanLine => ({
  transport: "weixin", addr: { kind: "group", chat: "wx_a" }, isDm: false, sender: { id: "wx_a" },
  msgId: "m1", at: 1_700_000_000_000, text: "hi", files: [], mentionsBot: true, mentionsOthers: [],
  handle: { transport: "weixin", data: { chatId: "wx_a" } }, ...over,
});

// ① 纯函数: 帧形状
{
  const [t] = framesOfLine(line(), "chat:wx_a");
  const b = (t as unknown as { body: Record<string, any>; headers: { req_id: string } }).body;
  assert.equal(b.msgtype, "text"); assert.equal(b.chatid, "wx_a"); assert.equal(b.chattype, "group"); assert.equal(b.from.userid, "wx_a");
  assert.equal(b.create_time, 1_700_000_000);
  assert.match((t as unknown as { headers: { req_id: string } }).headers.req_id, /^wx:wx_a:/, "微信帧 req_id 保持 wx: 前缀 (旧 client.replyStream 路径靠它分流)");
  const img = framesOfLine(line({ text: "", files: [{ kind: "image", ref: "wxcdn:1" }] }), "chat:wx_a");
  assert.equal((img[0] as any).body.msgtype, "image");
  const mixed = framesOfLine(line({ text: "看图", files: [{ kind: "image", ref: "wxcdn:1" }, { kind: "image", ref: "wxcdn:2" }] }), "chat:wx_a");
  assert.equal(mixed.length, 1); assert.equal((mixed[0] as any).body.mixed.msg_item.length, 3);
  const withFile = framesOfLine(line({ text: "文件在此", files: [{ kind: "file", ref: "wxcdn:f", name: "a.txt" }] }), "chat:wx_a");
  assert.deepEqual(withFile.map((f) => (f as any).body.msgtype), ["file", "text"], "文件先, 字随后");
  const fs = framesOfLine(line({ transport: "feishu", addr: { kind: "group", chat: "oc_x" }, sender: { id: "feishu:ou_1" }, replyTo: { text: "被引" } }), "feishu:chat:oc_x");
  assert.equal((fs[0] as any).body.chatid, "feishu:chat:oc_x", "命名空间 room id 原样进 chatid");
  assert.equal((fs[0] as any).body.quote.text.content, "被引");
  assert.equal(framesOfLine(line({ text: "", files: [] }), "chat:wx_a").length, 0, "空消息没有帧");
}

// ② 路由: 微信行 → 同一套 gate → dispatch 带 handle / principal; 回话经 registry
const ROOT = mkdtempSync(join(tmpdir(), "integrate-wire-"));
const cfg = ConfigSchema.parse({
  bot: { botId: "t", secret: "t" }, daemon: { stateDir: join(ROOT, "state") },
  wrc: { allowFrom: ["chat:wx_a", "feishu:chat:oc_x"], mirror: { inboxDir: join(ROOT, "inbox") } },
  defaultChat: "chat:wx_a",
});
const store = bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
for (const [i, k] of ["chat:wx_a", "feishu:chat:oc_x", "chat:wx_stranger"].entries()) store.upsert(k, { identity: k, name: `w${i}`, description: "x", bornAt: 1 + i });
const dispatched: Array<{ principal: string; text: string; images?: string[]; handle: HumanLine["handle"] }> = [];
const sent: Array<{ room: string; md: string }> = [];
const wireReplies: unknown[] = [];
const downloaded: string[] = [];
const inbox = join(ROOT, "dl"); 
const wxT = {
  id: "weixin", roomOf: (a: { chat: string }) => `chat:${a.chat}`, placeholder: undefined,
  download: async (ref: { ref: string }) => { downloaded.push(ref.ref); const p = join(ROOT, "pic.png"); writeFileSync(p, Buffer.from([1, 2, 3])); return { ok: true as const, path: p }; },
} as unknown as Transport;
const fsT = { id: "feishu", roomOf: (a: { chat: string }) => `feishu:chat:${a.chat}`, download: async () => ({ ok: false as const, reason: "x" }) } as unknown as Transport;
const registry = { byId: (id: string) => (id === "weixin" ? wxT : id === "feishu" ? fsT : undefined), send: async (room: string, m: { md: string }) => { sent.push({ room, md: m.md }); return { ok: true }; } };
const bridge = {
  hasMirrorTarget: (p: string) => p !== "chat:wx_stranger", isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }),
  getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }), newSession: async () => ({ ok: true }),
  dispatch: async (a: never) => { dispatched.push(a); },
  armCharter: () => undefined, chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }), killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
};
const client = { on: () => undefined, replyStream: async (...a: unknown[]) => { wireReplies.push(a); return {}; }, downloadFile: async () => { throw new Error("企微下载不该被调"); } };
const port = installInboundRouter(client as never, cfg, pino({ level: process.env.DBG ? "debug" : "silent" }), bridge as never, join(ROOT, "unused.jsonc"),
  (<T>(write: () => T) => ({ r: write(), note: Promise.resolve("") })) as never, { viaSink: true, transports: registry as never });
const settle = () => new Promise((r) => setTimeout(r, 50));

port.message(line({ text: "你好" }));
await settle();
assert.equal(dispatched.length, 1);
assert.equal(dispatched[0]!.principal, "chat:wx_a");
assert.equal(dispatched[0]!.text, "你好");
assert.deepEqual(dispatched[0]!.handle, { transport: "weixin", data: { chatId: "wx_a" } }, "dispatch 带 HumanLine.handle, 不再由 legacyHandleOf 现推");

// 图: 经传输下载, 不碰企微 downloadFile
port.message(line({ msgId: "m2", text: "", files: [{ kind: "image", ref: "wxcdn:img1" }] }));
await settle();
assert.deepEqual(downloaded, ["wxcdn:img1"]);
assert.equal(dispatched[1]!.images?.length, 1);

// 未授权的微信号: 回话走 registry.send, 不走企微 replyStream
port.message(line({ msgId: "m3", addr: { kind: "group", chat: "wx_stranger" }, sender: { id: "wx_stranger" } }));
await settle();
assert.equal(dispatched.length, 2, "未授权不 dispatch");
assert.equal(sent.length, 1);
assert.equal(sent[0]!.room, "chat:wx_stranger");
assert.match(sent[0]!.md, /未授权/);
assert.equal(wireReplies.length, 0, "非企微人话的回话不碰企微 replyStream");

// 飞书: 命名空间 chatid 就是 principal
port.message(line({ transport: "feishu", msgId: "f1", addr: { kind: "group", chat: "oc_x" }, sender: { id: "feishu:ou_1" }, handle: { transport: "feishu", data: {} }, text: "hello" }));
await settle();
assert.equal(dispatched.at(-1)!.principal, "feishu:chat:oc_x");
assert.equal(dispatched.at(-1)!.handle?.transport, "feishu");

console.log("integrate-wire: 非企微入站翻帧 / 回话与下载走传输 / dispatch 带 handle");

// ═══════════ 返修 (reviewer 7 条 + 次要) ═══════════
import { readFileSync } from "node:fs";
import { openSilentPlaceholder } from "../shared/transport.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { routeRegistryMedia } from "../daemon/outbound.js";
import { ackClaim } from "../daemon/claim.js";

// 1. 占位: 只对 caps.placeholder.silent 的传输开; 飞书 / Slack 式「open 落一条消息」的传输不开 (没人持句柄收口 = 每句人话留一条孤儿)
{
  const opened: string[] = [];
  const mk = (id: string, silent: boolean): Transport => ({
    id, caps: { placeholder: { windowMs: 1, ...(silent ? { silent: true } : {}) } },
    placeholder: { open: async () => { opened.push(id); return undefined; } },
  }) as unknown as Transport;
  const h = { transport: "x", data: {} };
  assert.equal(await openSilentPlaceholder(mk("weixin", true), h), true);
  assert.equal(await openSilentPlaceholder(mk("feishu", false), h), false);
  assert.equal(await openSilentPlaceholder(mk("slack", false), h), false);
  assert.equal(await openSilentPlaceholder(undefined, h), false);
  assert.deepEqual(opened, ["weixin"], "只有 silent 的开过");
  const wx = readFileSync(new URL("../daemon/transport/weixin/transport.ts", import.meta.url), "utf8");
  assert.match(wx, /placeholder: \{ windowMs: 24 \* 3600_000, silent: true \}/, "微信的 typing 占位声明 silent");
}

// 2. 源码守卫: mirror 的 plan / askq / picker 卡流不再传 client (传了就回落 cardPortOfClient → 飞书 / Slack 的卡发到企微 chatid、微信卡进已删入站半边的旧账)
{
  const src = readFileSync(new URL("../daemon/mirror-bridge.ts", import.meta.url), "utf8");
  for (const f of ["runMirrorPlanFlow", "runMirrorAskqFlow", "runMirrorPickerFlow"]) {
    const call = new RegExp(`${f}\\(\\{([\\s\\S]*?)\\n\\s{8,12}\\}\\)`).exec(src)?.[1] ?? "";
    assert.ok(call, `${f} 调用点找得到`);
    assert.ok(!/^\s*client,?$/m.test(call), `${f} 不传 client`);
    assert.match(call, /^\s*cards,?$/m, `${f} 传 registry 卡片端口`);
  }
  const idx = readFileSync(new URL("../daemon/index.ts", import.meta.url), "utf8");
  assert.ok(!/client: ws\.client, cards: cardPort/.test(idx), "index.ts 不再同时传 client");
}

// 3. 一条人话拆多帧: msgid 各自唯一 (账本按 ext 去重, 同 id 只留一条); 第 0 帧沿用原 id
{
  const fr = framesOfLine(line({ transport: "slack", addr: { kind: "group", chat: "C1" }, text: "评论", files: [{ kind: "file", ref: "u1" }, { kind: "file", ref: "u2" }] }), "slack:chat:C1");
  const ids = fr.map((f) => (f as any).body.msgid as string);
  assert.equal(fr.length, 3);
  assert.equal(new Set(ids).size, 3, "msgid 互不相同");
  assert.equal(ids[0], "m1", "首帧沿用原 id (引用 / 去重照旧)");
  assert.equal(new Set(fr.map((f) => (f as any).headers.req_id)).size, 3);
}

// 4. 提及事实随帧: 私聊 = single; mention 事实在 body; inbound 直接信它 (@bot 不靠文本、私聊不当群、@别人而没 @bot 才丢)
{
  const dm = framesOfLine(line({ transport: "feishu", isDm: true, addr: { kind: "direct", chat: "ou_1" }, sender: { id: "feishu:ou_1" }, mentionsBot: true, mentionsOthers: [] }), "feishu:user:ou_1")[0] as any;
  assert.equal(dm.body.chattype, "single", "私聊不当群");
  assert.deepEqual(dm.body.wz_mention, { bot: true, others: [] });
  const before = dispatched.length;
  const fl = (over: Partial<HumanLine>): HumanLine => line({ transport: "feishu", msgId: "f" + Math.random(), addr: { kind: "group", chat: "oc_x" }, sender: { id: "feishu:ou_1" }, handle: { transport: "feishu", data: {} }, ...over });
  port.message(fl({ text: "请看一下", mentionsBot: true }));
  port.message(fl({ text: "请让 Alice 看下", mentionsBot: false, mentionsOthers: ["Alice"] }));
  port.message(fl({ text: "请让 Alice 看下", mentionsBot: true, mentionsOthers: ["Alice"] }));
  port.message(fl({ text: "@本机无关 的 token 例如 @foo", mentionsBot: false, mentionsOthers: [] }));
  await settle();
  const got = dispatched.slice(before) as unknown as Array<{ text: string; mentionBot?: boolean }>;
  assert.equal(got.length, 3, "只丢「@ 了别人而没 @ bot」那一句");
  assert.equal(got[0]!.mentionBot, true, "适配器说 @ 了 bot → mention:bot (正文里没有 @token)");
  assert.equal(got[1]!.mentionBot, true, "@bot 又 @ 别人: 放行");
  assert.equal(got[2]!.mentionBot, undefined, "没 @ 的话不记 mention, 也不把 @foo 当 bot 名剥掉");
  assert.ok(got[2]!.text.includes("@foo"));
}

// 5. 分段启动 + 带超时的停: 企微先起, 其余晚起; 卡住的 stop 不拖住关机
{
  const log: string[] = [];
  const fake = (id: string, stopHangs = false): Transport => ({
    id, caps: {} as never, owns: () => false, addrOf: () => undefined, roomOf: () => "", status: () => ({ up: true }), reachable: () => true,
    start: async () => { log.push(`start:${id}`); }, stop: stopHangs ? () => new Promise<void>(() => undefined) : async () => { log.push(`stop:${id}`); },
  }) as unknown as Transport;
  const r = createTransportRegistry();
  r.register(fake("wecom")); r.register(fake("weixin")); r.register(fake("slack", true));
  const sink = { message: () => undefined, action: () => undefined, lifecycle: () => undefined };
  await r.start(sink, { only: ["wecom"] });
  assert.deepEqual(log, ["start:wecom"]);
  await r.start(sink, { except: ["wecom"] });
  assert.deepEqual(log, ["start:wecom", "start:weixin", "start:slack"]);
  const t0 = Date.now();
  await r.stop(100);
  assert.ok(Date.now() - t0 < 1000, "slack 的 stop 永不返回也只等 timeout");
  assert.ok(log.includes("stop:wecom") && log.includes("stop:weixin"));
}

// 6. /id 给的 id 与准入判的是同一份 (飞书 / Slack 命名空间 id 不再套 chat: / user:)
{
  const before = sent.length;
  port.message(line({ transport: "feishu", msgId: "id1", addr: { kind: "group", chat: "oc_x" }, sender: { id: "feishu:ou_9" }, handle: { transport: "feishu", data: {} }, text: "/id" }));
  await settle();
  const md = sent.slice(before).map((s) => s.md).join("\n");
  assert.ok(md.includes("`feishu:chat:oc_x`") && md.includes("`feishu:ou_9`"), md);
  assert.ok(!md.includes("chat:feishu") && !md.includes("user:feishu"), "没有拼错的 chat:feishu / user:feishu");
}

// 8a. 媒体: 飞书 / Slack 的文件随 registry.send 的 files 走; 企微 / 微信照旧走 inner
{
  const calls: string[] = [];
  const reg = { of: (room: string) => ({ id: room.startsWith("feishu:") ? "feishu" : room.startsWith("chat:wx_") ? "weixin" : "wecom" }) as never, send: async (room: string, m: any) => { calls.push(`reg:${room}:${m.files?.[0]?.name}:${JSON.stringify(m.md)}`); return { ok: true }; } };
  const inner = { send: async (t: string) => { calls.push(`inner:${t}`); return { ok: true as const, kind: "file" as const, name: "x", bytes: 1 }; }, plan: () => ({ ok: true as const, kind: "file" as const, name: "x", bytes: 1 }) };
  const m = routeRegistryMedia(reg, inner);
  const f = join(ROOT, "a.txt"); writeFileSync(f, "hello world");
  const r1 = await m.send("feishu:chat:oc_x", { path: f });
  assert.equal(r1.ok, true);
  await m.send("chat:wrABC", { path: f });
  await m.send("chat:wx_a", { path: f });
  assert.deepEqual(calls, ['reg:feishu:chat:oc_x:a.txt:""', "inner:chat:wrABC", "inner:chat:wx_a"]);
  assert.equal((await m.send("feishu:chat:oc_x", { path: "relative.txt" })).ok, false, "相对路径被拒");
}

// 8b. 认领回执: 非企微经 via 发, 不碰企微 client
{
  const out: string[] = [];
  const noClient = { sendMessage: async () => { throw new Error("不该走企微"); } };
  await ackClaim(noClient as never, "feishu:user:ou_1", pino({ level: "silent" }), async (md) => { out.push(md); });
  assert.equal(out.length, 1);
  assert.match(out[0]!, /已设为默认会话/);
}

console.log("integrate-wire 返修: 占位 silent / 卡流走 registry / 多帧 msgid 唯一 / 提及事实 / 分段启动 + 停超时 / id 一致 / 媒体 / 认领回执");
