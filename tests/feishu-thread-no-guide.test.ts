// 合并核对: 飞书话题 room (`feishu:thread:<群>/<根>`) 不走新群引导、也不吃「裸话投 host」。
// 引导 (needsOnboarding) 与 sourceRouteHook 都只认 isGroupBase (`[ns:]chat:`) —— 话题键不匹配, 容器键 (`feishu:chat:<群>`) 匹配。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import type { HumanLine, Transport } from "../shared/transport.js";
import { installInboundRouter } from "../daemon/inbound.js";
import { needsOnboarding } from "../daemon/onboarding.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";

const ROOT = mkdtempSync(join(tmpdir(), "feishu-thread-guide-"));
const cfg = ConfigSchema.parse({
  bot: { botId: "t", secret: "t" }, daemon: { stateDir: join(ROOT, "state") },
  wrc: { allowFrom: ["feishu:ou_1"], mirror: { inboxDir: join(ROOT, "inbox") } },
  defaultChat: "user:home",
});
const store = bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
store.upsert("user:home", { identity: "user:home", name: "gsw", description: "x", kind: "global-steward", bornAt: 1 });

const THREAD = "feishu:thread:oc_new/om_root";
assert.equal(needsOnboarding(cfg, store, "feishu:chat:oc_new"), true, "容器键 (未绑) 要引导");
assert.equal(needsOnboarding(cfg, store, THREAD), false, "话题 room 键不引导");

const sent: string[] = [];
const guideCalls: string[] = [];
const mds: string[] = [];
const dispatched: Array<{ principal: string; named?: boolean }> = [];
const routeCalls: Array<{ base: string; bare: boolean }> = [];
const roomOf = (a: { kind: string; chat?: string; container?: string; root?: string }): string =>
  a.kind === "thread" ? `feishu:thread:${a.container}/${a.root}` : `feishu:chat:${a.chat}`;
const fsT = { id: "feishu", roomOf, download: async () => ({ ok: false as const, reason: "x" }) } as unknown as Transport;
const registry = { byId: (id: string) => (id === "feishu" ? fsT : undefined), send: async (r: string, m: { md: string }) => { sent.push(r); mds.push(m.md); return { ok: true }; } };
const bridge = {
  hasMirrorTarget: () => true, isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }), sessionInfo: () => undefined,
  getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }), newSession: async () => ({ ok: true }),
  dispatch: async (a: never) => { dispatched.push(a); },
  armCharter: () => undefined, chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }), killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
};
const client = { on: () => undefined, replyStream: async () => ({}), downloadFile: async () => { throw new Error("x"); } };
const port = installInboundRouter(client as never, cfg, pino({ level: "silent" }), bridge as never, join(ROOT, "unused.jsonc"),
  (<T>(write: () => T) => ({ r: write(), note: Promise.resolve("") })) as never, {
    viaSink: true, transports: registry as never,
    guideInbound: async (a: { base: string }) => { guideCalls.push(a.base); return { ok: true }; },
    sourceRoute: (b: string, o?: { bare?: boolean }) => { routeCalls.push({ base: b, bare: !!o?.bare }); return undefined; },
  } as never);
const line = (over: Partial<HumanLine>): HumanLine => ({
  transport: "feishu", addr: { kind: "group", chat: "oc_new" }, isDm: false, sender: { id: "feishu:ou_1" },
  msgId: "f1", at: 1_700_000_000_000, text: "你好", files: [], mentionsBot: true, mentionsOthers: [],
  handle: { transport: "feishu", data: {} }, ...over,
});
const settle = () => new Promise((r) => setTimeout(r, 60));

// 话题里的话 (含 /help): 引导不接管, 不发引导话术
port.message(line({ msgId: "t1", addr: { kind: "thread", container: "oc_new", root: "om_root" }, text: "话题里一句" }));
port.message(line({ msgId: "t2", addr: { kind: "thread", container: "oc_new", root: "om_root" }, text: "/help" }));
await settle();
assert.deepEqual(guideCalls, [], "话题行不进引导化身");
assert.ok(mds.every((m) => !m.includes("初始化")), "话题 room 没收到新群引导话术"); // 引导话术都带「初始化」; /help 走的是普通帮助
assert.ok(mds.some((m) => m.includes("agentteam 命令")), "/help 在话题里照常答普通帮助");

// 对照: 同一容器的顶层群消息仍走引导
port.message(line({ msgId: "g1", text: "群里一句" }));
await settle();
assert.deepEqual(guideCalls, ["feishu:chat:oc_new"], "容器的顶层群消息照旧进引导");
console.log("feishu-thread-no-guide ok");
