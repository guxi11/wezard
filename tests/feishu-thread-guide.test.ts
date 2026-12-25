// 飞书话题群 (`feishu:thread:<群>/<根>`) 的新群引导: 与企微频道同一口径 ——
// 引导与绑定的粒度是容器 (`feishu:chat:<群>`), 引导化身住人说话的那个话题 room;
// 容器一旦已绑 (频道表 / chatPolicy), 新话题直接短路, 不再进引导 (也不吃「裸话投 host」)。
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import type { HumanLine, Transport } from "../shared/transport.js";
import { installInboundRouter } from "../daemon/inbound.js";
import { channelOf } from "../daemon/channel-posts.js";
import { bindSteward, needsOnboarding } from "../daemon/onboarding.js";
import { appointedChannelSteward, appointedSteward } from "../daemon/steward.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";

const ROOT = mkdtempSync(join(tmpdir(), "feishu-thread-guide-"));
const cfg = ConfigSchema.parse({
  bot: { botId: "t", secret: "t" }, daemon: { stateDir: join(ROOT, "state") },
  wrc: { allowFrom: ["feishu:ou_1"], mirror: { inboxDir: join(ROOT, "inbox") } },
  defaultChat: "user:home",
});
const sourcePath = join(ROOT, "config.jsonc");
writeFileSync(sourcePath, "{\n  \"bot\": { \"botId\": \"t\" }\n}\n");
const store = bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
store.upsert("user:home", { identity: "user:home", name: "gsw", description: "x", kind: "global-steward", bornAt: 1 });

const THREAD = "feishu:thread:oc_new/om_root";
assert.equal(needsOnboarding(cfg, store, "feishu:chat:oc_new"), true, "容器键 (未绑) 要引导");
assert.equal(needsOnboarding(cfg, store, THREAD), false, "话题 room 键不引导");

const sent: string[] = [];
const guideCalls: string[] = [];
const guideRooms: Array<string | undefined> = [];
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
    guideInbound: async (a: { base: string; room?: string }) => { guideCalls.push(a.base); guideRooms.push(a.room); return { ok: true }; },
    sourceRoute: (b: string, o?: { bare?: boolean }) => { routeCalls.push({ base: b, bare: !!o?.bare }); return undefined; },
  } as never);
const line = (over: Partial<HumanLine>): HumanLine => ({
  transport: "feishu", addr: { kind: "group", chat: "oc_new" }, isDm: false, sender: { id: "feishu:ou_1" },
  msgId: "f1", at: 1_700_000_000_000, text: "你好", files: [], mentionsBot: true, mentionsOthers: [],
  handle: { transport: "feishu", data: {} }, ...over,
});
const settle = () => new Promise((r) => setTimeout(r, 60));

const thread = (msgId: string, container: string, root: string, text: string): HumanLine =>
  line({ msgId, addr: { kind: "thread", container, root }, text });

// ① 未绑容器的话题: 进引导, 引导状态键 = 容器键, 引导化身住这个话题 room
port.message(thread("t1", "oc_new", "om_root", "话题里一句"));
await settle();
assert.deepEqual(guideCalls, ["feishu:chat:oc_new"], "未绑容器的话题行进引导 (键 = 容器)");
assert.deepEqual(guideRooms, [THREAD], "引导化身落在人说话的那个话题 room");
assert.equal(channelOf(cfg, "feishu:chat:oc_new"), "feishu:chat:oc_new", "容器被认成频道 (bindSteward 才会落频道表)");

// ② 同容器的另一个话题: 仍是同一条引导 (键相同), room 换成这个话题
port.message(thread("t2", "oc_new", "om_root2", "另一个话题"));
await settle();
assert.deepEqual(guideCalls, ["feishu:chat:oc_new", "feishu:chat:oc_new"], "同容器的话题共用一条引导");
assert.deepEqual(guideRooms, [THREAD, "feishu:thread:oc_new/om_root2"], "第二个话题的引导 room 是它自己");

// ③ /help 在引导期照常答 (免授权发现面), 不进引导化身
const callsBefore = guideCalls.length;
port.message(thread("t3", "oc_new", "om_root", "/help"));
await settle();
assert.equal(guideCalls.length, callsBefore, "/help 不进引导化身");
assert.ok(mds.some((m) => m.includes("agentteam 命令")), "/help 在话题里照常答普通帮助");

// ④ 绑定 (引导落定的 bindSteward): 容器一绑, 同容器的话题 (含已有的) 立刻短路, 新话题不再进引导
bindSteward(cfg, sourcePath, "feishu:chat:oc_new", "lisct");
assert.equal(cfg.wrc.channel.steward["feishu:chat:oc_new"], "lisct", "话题群的绑定落频道表 (话题键 chatPolicy 读不到)");
assert.equal(appointedSteward(cfg, "feishu:chat:oc_new"), "", "不落 chatPolicy");
assert.equal(appointedChannelSteward(cfg, THREAD), "lisct", "话题键经容器读到绑定 (stewardReception 用它)");
assert.equal(needsOnboarding(cfg, store, "feishu:chat:oc_new"), false, "绑完不再要引导");
const bound = guideCalls.length;
port.message(thread("t4", "oc_new", "om_root3", "绑完后的新话题"));
await settle();
assert.equal(guideCalls.length, bound, "容器已绑: 新话题短路, 不进引导");

// ⑤ 对照: 容器键已被 chatPolicy 绑过 (存量群) 的话题也短路; 别的未绑容器仍引导
cfg.chatPolicy = { ...cfg.chatPolicy, "feishu:chat:oc_policy": { steward: "wezard" } } as never;
port.message(thread("t5", "oc_policy", "om_p1", "存量群里的话题"));
await settle();
assert.equal(guideCalls.length, bound, "chatPolicy 已绑的容器: 话题不进引导");
port.message(thread("t6", "oc_other", "om_o1", "另一个未绑群的话题"));
await settle();
assert.equal(guideCalls.at(-1), "feishu:chat:oc_other", "别的未绑容器照样引导");

// ⑥ 对照: 同一容器的顶层群消息仍走引导 (未绑)
port.message(line({ msgId: "g1", addr: { kind: "group", chat: "oc_top" }, text: "群里一句" }));
await settle();
assert.equal(guideCalls.at(-1), "feishu:chat:oc_top", "顶层群消息照旧进引导");
assert.equal(guideRooms.at(-1), undefined, "顶层群消息的引导 room = 群自己, 不带话题 room");

// ⑦ 话题里点名 (`.name`) 不被引导拦: 人在明确找某个 wizard
const named = guideCalls.length;
port.message(thread("t7", "oc_other", "om_o1", ".gsw 你好"));
await settle();
assert.equal(guideCalls.length, named, "点名消息不进引导");
console.log("feishu-thread-guide ok");
