// 飞书 / Slack 群: (1) 新群走引导 (needsOnboarding 认命名空间群 id), 引导话术经 registry 发回飞书;
// (2) 裸消息 (没点名) 投 room 的 live host, 不把退群的接待人拉回来; 点名 `.name` 仍自动入群。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import type { HumanLine, Transport } from "../shared/transport.js";
import { isGroupBase } from "../shared/session-label.js";
import { DAEMON, foldRoom, type RoomOp, type RoomState, type Who } from "../shared/room.js";
import { bareDefersToHost, liveHostOf } from "../daemon/bare-route.js";
import { installInboundRouter } from "../daemon/inbound.js";
import { needsOnboarding } from "../daemon/onboarding.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";

// ── ① 判定: 群 id 形状 ──────────────────────────────────────────
assert.equal(isGroupBase("chat:wrX"), true);
assert.equal(isGroupBase("feishu:chat:oc_1"), true);
assert.equal(isGroupBase("slack:chat:C1"), true);
assert.equal(isGroupBase("user:u"), false);
assert.equal(isGroupBase("feishu:user:ou_1"), false, "飞书单聊不是群");
assert.equal(isGroupBase("feishu:thread:oc_1/t"), false, "飞书话题不是群 (话题群归 feishu-topic)");
assert.equal(isGroupBase("chat:"), false);

const ROOT = mkdtempSync(join(tmpdir(), "feishu-onboard-"));
const cfg = ConfigSchema.parse({
  bot: { botId: "t", secret: "t" }, daemon: { stateDir: join(ROOT, "state") },
  wrc: { allowFrom: ["feishu:ou_1"], mirror: { inboxDir: join(ROOT, "inbox") } },
  defaultChat: "user:home",
});
const empty = bindWizardStore(loadWizardStore(join(ROOT, "w0.json")));
assert.equal(needsOnboarding(cfg, empty, "feishu:chat:oc_new"), true, "飞书新群要引导");
assert.equal(needsOnboarding(cfg, empty, "slack:chat:C9"), true, "Slack 新群要引导");
assert.equal(needsOnboarding(cfg, empty, "feishu:user:ou_1"), false, "飞书单聊不引导");
assert.equal(needsOnboarding(cfg, empty, "chat:wrNEW"), true, "企微新群照旧");
const bound = ConfigSchema.parse({ ...cfg, chatPolicy: { "feishu:chat:oc_new": { steward: "wezard" } } });
assert.equal(needsOnboarding(bound, empty, "feishu:chat:oc_new"), false, "已绑管家 (chatPolicy 键是飞书群 id) 不再引导");

// ── ② 纯函数: 裸消息转投 host ──────────────────────────────────
const W = (id: string): Who => ({ kind: "wizard", id });
const room = "feishu:chat:oc_g";
const st: RoomState = foldRoom(room, [
  { op: "open", at: 1, room, kind: "wecom-group", by: DAEMON },
  { op: "join", at: 2, room, who: W("host1"), ord: 1, via: "founder", by: DAEMON },
] as RoomOp[]);
const recs: Record<string, { target: string; guide: boolean }> = { host1: { target: "feishu:chat:oc_g#host", guide: false }, g1: { target: "x#guide", guide: true } };
assert.deepEqual(liveHostOf(st, (u) => recs[u])?.target, "feishu:chat:oc_g#host");
assert.equal(liveHostOf(undefined, (u) => recs[u]), undefined);
assert.equal(liveHostOf(st, () => undefined), undefined, "host 不在名册上 = 不算 live");
assert.equal(liveHostOf(st, () => ({ target: "t", guide: true })), undefined, "引导化身不算常驻 host");
const base = { state: st, routed: W("steward1"), hostLive: true };
assert.equal(bareDefersToHost({ ...base, named: false }), true, "裸话 + 接待人不在 room + 有 live host → 投 host");
assert.equal(bareDefersToHost({ ...base, named: true }), false, "点名: 照旧自动入群");
assert.equal(bareDefersToHost({ ...base, named: undefined }), false, "老调用方不带 named: 老行为");
assert.equal(bareDefersToHost({ ...base, named: false, routed: W("host1") }), false, "routed 就在 room 里: 不改道");
assert.equal(bareDefersToHost({ ...base, named: false, hostLive: false }), false, "没有 live host: 老行为 (接待人顶上)");
assert.equal(bareDefersToHost({ ...base, named: false, state: undefined }), false, "room 还没开: 老行为");

// ── ③ inbound: 飞书新群引导话术经 registry 发出; dispatch 带 named ──
const sent: Array<{ room: string; md: string }> = [];
const wireReplies: unknown[] = [];
const dispatched: Array<{ principal: string; text: string; named?: boolean }> = [];
const guideCalls: Array<{ base: string; text: string }> = [];
const fsT = { id: "feishu", roomOf: (a: { chat: string }) => `feishu:chat:${a.chat}`, download: async () => ({ ok: false as const, reason: "x" }) } as unknown as Transport;
const registry = { byId: (id: string) => (id === "feishu" ? fsT : undefined), send: async (r: string, m: { md: string }) => { sent.push({ room: r, md: m.md }); return { ok: true }; } };
const store = bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
store.upsert("user:home", { identity: "user:home", name: "gsw", description: "x", kind: "global-steward", bornAt: 1 });
store.upsert("feishu:chat:oc_old", { identity: "feishu:chat:oc_old", name: "old", description: "x", bornAt: 2 });
store.upsert("feishu:chat:oc_old#fix", { identity: "feishu:chat:oc_old#fix", name: "fix", description: "x", bornAt: 3 });
const routeCalls: Array<{ base: string; bare: boolean }> = [];
const bridge = {
  hasMirrorTarget: () => true, isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }), sessionInfo: () => undefined,
  getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }), newSession: async () => ({ ok: true }),
  dispatch: async (a: never) => { dispatched.push(a); },
  armCharter: () => undefined, chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }), killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
};
const client = { on: () => undefined, replyStream: async (...a: unknown[]) => { wireReplies.push(a); return {}; }, downloadFile: async () => { throw new Error("x"); } };
const port = installInboundRouter(client as never, cfg, pino({ level: process.env.DBG ? "debug" : "silent" }), bridge as never, join(ROOT, "unused.jsonc"),
  (<T>(write: () => T) => ({ r: write(), note: Promise.resolve("") })) as never, {
    viaSink: true, transports: registry as never,
    guideInbound: async (a: { base: string; text: string }) => { guideCalls.push({ base: a.base, text: a.text }); return { ok: true }; },
    // 普通群的 host 优先: 只对 bare 查询回 host
    sourceRoute: (b: string, o?: { bare?: boolean }) => { routeCalls.push({ base: b, bare: !!o?.bare }); return b === "feishu:chat:oc_old" && o?.bare ? { room: b, target: "feishu:chat:oc_old#fix" } : undefined; },
  } as never);
const line = (over: Partial<HumanLine> = {}): HumanLine => ({
  transport: "feishu", addr: { kind: "group", chat: "oc_new" }, isDm: false, sender: { id: "feishu:ou_1" },
  msgId: "f1", at: 1_700_000_000_000, text: "你好", files: [], mentionsBot: true, mentionsOthers: [],
  handle: { transport: "feishu", data: {} }, ...over,
});
const settle = () => new Promise((r) => setTimeout(r, 60));

// 新群: /help 在引导期照样答, 且经 registry.send 发回飞书 (不碰企微 replyStream)
port.message(line({ msgId: "h1", text: "/help" }));
await settle();
assert.equal(sent.length, 1, "引导期系统话术经飞书发出");
assert.equal(sent[0]!.room, "feishu:chat:oc_new");
assert.equal(wireReplies.length, 0);
assert.equal(dispatched.length, 0, "引导期人话不 dispatch 给管家");
// 新群普通话: 交给引导化身 (落 room 的 guideInbound), 不走管家 dispatch
port.message(line({ msgId: "h2", text: "你好" }));
await settle();
assert.deepEqual(guideCalls.map((g) => g.base), ["feishu:chat:oc_new"], "飞书新群的话进引导");
assert.equal(dispatched.length, 0);

// 已有默认会话的飞书群: 裸话 named=false 且接待取 host; 点名 named=true
port.message(line({ msgId: "d1", addr: { kind: "group", chat: "oc_old" }, text: "裸话" }));
await settle();
assert.equal(dispatched.at(-1)!.principal, "feishu:chat:oc_old#fix", "bare 查询命中 host");
assert.equal(dispatched.at(-1)!.named, false);
assert.ok(routeCalls.some((c) => c.base === "feishu:chat:oc_old" && c.bare), "裸话以 bare 查 sourceRoute");
port.message(line({ msgId: "d2", addr: { kind: "group", chat: "oc_old" }, text: ".old 点名" }));
await settle();
assert.equal(dispatched.at(-1)!.principal, "feishu:chat:oc_old", "点名不吃 host 优先");
assert.equal(dispatched.at(-1)!.named, true);

console.log("feishu-onboard ok");
