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
