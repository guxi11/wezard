// mirror-bridge 改走 Transport (P2-cut-bridge) 的直接回归: 跑**真** startMirror (不碰 tmux / 会话), 对端是假传输 / 假企微 client。
//   1. 占位气泡的收尾回话 (replyOnInbound: 无会话提示): 走 Transport.placeholder.open(h, md) → cover; 开不了退回 send
//   2. 接线前 (不注入 transports): createWecomTransport 包 client, 企微路径的帧序与旧 client.replyStream(…, true) 一致; 微信 room 退回 client 补丁栈
//   3. 卡片点击: installMirrorEventListener 把企微点击帧经适配器拆成中立 CardAction → bridge.onCardAction (未知 key 静默忽略, 工具详情过期只记日志)
// 运行: npx tsx tests/mirror-bridge-transport.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import type { Addr, Card, CardAction, OutMsg, Placeholder, ReplyHandle, SendResult, Transport, TransportCaps } from "../shared/transport.js";
import { loadMirrorStore } from "../daemon/mirror-store.js";
import { installMirrorEventListener, startMirror } from "../daemon/mirror-bridge.js";
import { FakeWecomClient } from "./support/fake-wecom-client.js";

const log = pino({ level: "silent" });
const root = mkdtempSync(join(tmpdir(), "mirror-bridge-transport-"));
const mkCfg = () => ConfigSchema.parse({ bot: { botId: "aibTEST", secret: "s" }, daemon: { stateDir: join(root, "state") }, wrc: { allowFrom: ["user:tester"] } });
const mkBridge = (extra: Record<string, unknown>, client = new FakeWecomClient()) => {
  const cfg = mkCfg();
  const bridge = startMirror({ cfg, log, client: client.asClient(), store: loadMirrorStore(join(root, `store-${Math.random().toString(36).slice(2)}.json`)), ...extra });
  return { bridge, client, cfg };
};

// ── 记录型假传输 ──────────────────────────────────────────────────────────
const caps = (over: Partial<TransportCaps> = {}): TransportCaps => ({
  markdown: "plain", maxTextBytes: 1000, placeholder: { windowMs: 1234 }, cards: "native", cardUpdateWindowMs: 5000,
  threads: false, createThread: false, replyToId: false, media: "inline", history: false, ...over,
});
const stub = (over: { openFails?: boolean; coverFails?: boolean } = {}) => {
  const calls: string[] = [];
  const sent: Array<{ addr: Addr; m: OutMsg }> = [];
  const placeholder: Placeholder = {
    open: async (h: ReplyHandle, md?: string) => { calls.push(`open:${md ?? ""}`); return over.openFails ? undefined : { transport: "feishu", data: { from: h.data } }; },
    update: async (_h, md) => { calls.push(`update:${md}`); return true; },
    cover: async (_h, md) => { calls.push(`cover:${md}`); return !over.coverFails; },
    close: async () => { calls.push("close"); },
  };
  const t: Transport = {
    id: "feishu", caps: caps(), owns: (r) => r.startsWith("feishu:"),
    addrOf: (r) => (r.startsWith("feishu:chat:") ? { kind: "group", chat: r.slice("feishu:chat:".length) } : undefined),
    roomOf: (a) => `feishu:chat:${(a as { chat: string }).chat}`,
    start: async () => undefined, stop: async () => undefined, status: () => ({ up: true }), reachable: () => true,
    send: async (addr: Addr, m: OutMsg): Promise<SendResult> => { sent.push({ addr, m }); calls.push(`send:${m.md}`); return { ok: true }; },
    placeholder,
    sendCard: async (_a: Addr, _c: Card) => ({ ok: true }),
    updateCard: async () => true, download: async () => ({ ok: false, reason: "n/a" }),
  };
  return { t, calls, sent };
};
const noSession = "[wezard] 本聊天还没有会话 — 发 `/new` 开一个";
const dispatchArgs = (over: Record<string, unknown> = {}) => ({
  principal: "feishu:chat:oc_1", text: "hi", frame: { headers: { req_id: "r1" }, body: { msgid: "M1" } } as never, streamId: "M1",
  handle: { transport: "feishu", data: { msg: "M1" } } as ReplyHandle, ...over,
});

// 1. 无会话提示: open(h, md) → cover(同 md); 带了 handle 就用它, 不现推
{
  const s = stub();
  const { bridge } = mkBridge({ transports: { of: () => s.t } });
  await bridge.dispatch(dispatchArgs());
  assert.equal(s.calls[0]?.startsWith("open:"), true);
  assert.ok(s.calls[0]!.includes("本聊天还没有会话"), "open 首帧就是这句话 (不是「…」)");
  assert.equal(s.calls[1], `cover:${s.calls[0]!.slice("open:".length)}`, "cover 收口同一句");
  assert.equal(s.sent.length, 0, "cover 成功就不再另发");
  bridge.shutdown();
}
// 1b. open 开不了 / cover 被拒: 退回普通消息发到原 room
for (const over of [{ openFails: true }, { coverFails: true }]) {
  const s = stub(over);
  const { bridge } = mkBridge({ transports: { of: () => s.t } });
  await bridge.dispatch(dispatchArgs());
  assert.equal(s.sent.length, 1, `占位不成就 send: ${JSON.stringify(over)}`);
  assert.deepEqual(s.sent[0]!.addr, { kind: "group", chat: "oc_1" });
  assert.ok(s.sent[0]!.m.md.includes("本聊天还没有会话"));
  bridge.shutdown();
}
// 1c. 传输不认这个 room (of → undefined): 不抛、不发
{
  const { bridge } = mkBridge({ transports: { of: () => undefined } });
  await bridge.dispatch(dispatchArgs());
  bridge.shutdown();
}
console.log("  ✓ 占位气泡收尾: open(h, md) → cover / 退回 send / 无传输不抛");

// 2. 接线前: createWecomTransport 包 client —— 老形态 (流帧 finish=true 带同一句) 不变
{
  const { bridge, client } = mkBridge({});
  const frame = { cmd: "aibot_msg_callback", headers: { req_id: "req-9" }, body: { msgid: "M9", chatid: "wrG", chattype: "group", from: { userid: "alice" }, msgtype: "text", text: { content: "hi" } } };
  await bridge.dispatch({ principal: "chat:wrG", text: "hi", frame: frame as never, streamId: "M9" });
  const fin = client.streams.at(-1)!;
  assert.deepEqual({ id: fin.streamId, finish: fin.finish, same: fin.frame.body.msgid }, { id: "M9", finish: true, same: "M9" });
  assert.ok(fin.content.includes("本聊天还没有会话"));
  assert.equal(client.sent.length, 0, "走流收口, 不另发普通消息");
  bridge.shutdown();
}
console.log("  ✓ 接线前企微路径: 无 registry 时 createWecomTransport 包 client, 收口帧形态不变");

// 3. 点击帧 → CardAction → bridge.onCardAction
{
  const { bridge, client } = mkBridge({});
  const seen: CardAction[] = [];
  const wrapped = { ...bridge, onCardAction: async (a: CardAction) => { seen.push(a); return bridge.onCardAction(a); } };
  installMirrorEventListener(client.asClient(), wrapped, log);
  const click = (key: string, taskId: string) => client.emit("event.template_card_event", {
    cmd: "aibot_event_callback", headers: { req_id: "click-1" },
    body: { msgid: "e1", chattype: "single", from: { userid: "alice" }, msgtype: "event", event: { eventtype: "template_card_event", template_card_event: { event_key: key, task_id: taskId } } },
  });
  click("TOOL_DETAIL|t-gone", "t-gone");
  click("whatever:else", "x");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen.map((a) => [a.key, a.card, a.actor]), [["TOOL_DETAIL|t-gone", "t-gone", "alice"], ["whatever:else", "x", "alice"]]);
  assert.equal(client.sent.length, 0, "过期的工具详情 / 不认的 key: 不发任何东西");
  bridge.shutdown();
}
console.log("  ✓ 点击帧 → 中立 CardAction → onCardAction: 未知 key 忽略, 工具详情过期只记日志");

console.log("mirror-bridge-transport: all ok");
process.exit(0);
