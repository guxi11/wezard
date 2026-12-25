// 多账号集成 (N1 registry + N3 策略): 两个 fake 飞书账号 + 默认飞书 + fake slack 经同一个 registry 并存,
// 真 inbound 路由 + 真账本 (openRoomStore) —— 准入按实例、同群冲突被挡且只提示一次、默认实例 id 不变、点击回到原账号。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { chatOwnerIn } from "../shared/chat-owner.js";
import { DAEMON } from "../shared/room.js";
import type { CardAction, InboundSink, Card } from "../shared/transport.js";
import { cardPortOfRegistry } from "../daemon/card-port.js";
import { installInboundRouter } from "../daemon/inbound.js";
import { openRoomStore } from "../daemon/rooms.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";
import { createFakeTransport } from "./support/fake-transport.js";

const ROOT = mkdtempSync(join(tmpdir(), "multi-acct-"));
const cfg = ConfigSchema.parse({
  bot: { botId: "t", secret: "t" }, daemon: { stateDir: join(ROOT, "state") },
  wrc: { allowFrom: ["feishu:ou_alice", "slack:ou_alice"], mirror: { inboxDir: join(ROOT, "inbox") } },
  defaultChat: "user:home",
  transports: {
    feishu: { appId: "a", appSecret: "s" }, slack: { botToken: "xoxb-1", appToken: "xapp-1" },
    accounts: {
      sales: { kind: "feishu", appId: "a2", appSecret: "s2", allowFrom: ["feishu@sales:ou_alice"] },
      ops: { kind: "feishu", appId: "a3", appSecret: "s3" },
      team: { kind: "feishu", appId: "a4", appSecret: "s4", allowFrom: ["feishu@team:ou_alice"] },
    },
  },
});
const wiz = bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
wiz.upsert("user:home", { identity: "user:home", name: "gsw", description: "x", kind: "global-steward", bornAt: 1 });

const def = createFakeTransport({ id: "feishu" }), sales = createFakeTransport({ id: "feishu", account: "sales" });
const ops = createFakeTransport({ id: "feishu", account: "ops" }), slack = createFakeTransport({ id: "slack" });
const team = createFakeTransport({ id: "feishu", account: "team" });
const registry = createTransportRegistry();
for (const r of [def, sales, ops, slack, team]) registry.register(r.transport);
const texts = (r: { outbox: Array<{ kind: string; text?: string }> }): string[] => r.outbox.flatMap((o) => (o.kind === "text" ? [o.text!] : []));

// 账本: sales 最早建了 oc_1 这个群的 room → 它是 oc_1 的主人
const store = openRoomStore(join(ROOT, "rooms"));
store.ensure("feishu@sales:chat:oc_1", { at: 100, kind: "wecom-group", by: DAEMON });
store.ensure("feishu@ops:chat:oc_1", { at: 200, kind: "wecom-group", by: DAEMON });
assert.equal(chatOwnerIn(store, "feishu:chat:oc_1"), "sales");
assert.equal(chatOwnerIn(store, "feishu:chat:oc_2"), undefined);

const guideCalls: string[] = [];
// hasMirrorTarget=false: 有镜像会话的 who 会绕过 allowFrom (isMirrorTarget), 这里要真的走准入
const bridge = {
  hasMirrorTarget: () => false, isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }), sessionInfo: () => undefined,
  getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }), newSession: async () => ({ ok: true }), dispatch: async () => undefined,
  armCharter: () => undefined, chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }), killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
};
const client = { on: () => undefined, replyStream: async () => ({}), downloadFile: async () => { throw new Error("x"); } };
const port = installInboundRouter(client as never, cfg, pino({ level: "silent" }), bridge as never, join(ROOT, "unused.jsonc"),
  (<T>(write: () => T) => ({ r: write(), note: Promise.resolve("") })) as never, {
    viaSink: true, transports: registry, chatOwnerOf: (k) => chatOwnerIn(store, k),
    guideInbound: async (a: { base: string }) => { guideCalls.push(a.base); return { ok: true }; },
    sourceRoute: () => undefined,
  } as never);
const actions: CardAction[] = [];
const sink: InboundSink = { message: (l) => port.message(l), action: (a) => actions.push(a), lifecycle: () => undefined };
await registry.start(sink);
const settle = () => new Promise((r) => setTimeout(r, 80));
const alice = (ns: string) => ({ id: `${ns}ou_alice`, name: "alice" });

// 1. 默认实例的 id 与改前一字不变; 默认账号的人 (feishu:ou_alice) 在全局名单里
assert.equal(def.rooms.group, "feishu:chat:oc_1"); assert.equal(sales.rooms.group, "feishu@sales:chat:oc_1");
assert.equal(registry.of("feishu:chat:oc_2")?.account, undefined); assert.equal(registry.of("feishu@ops:chat:oc_2")?.account, "ops");
await def.emitMessage({ addr: { kind: "group", chat: "oc_2" }, sender: alice("feishu:"), text: "你好" });
await settle();
assert.deepEqual(guideCalls, ["feishu:chat:oc_2"], "默认实例的群 base 仍是 feishu:chat:oc_2, 无主人 = 放行");

// 2. 准入按实例: sales 的人 id 带 feishu@sales: 前缀, 在 sales 实例名单里; ops 没写名单, 全局里的老 feishu:ou_alice 不放行 feishu@ops:ou_alice
await sales.emitMessage({ addr: { kind: "group", chat: "oc_1" }, sender: alice("feishu@sales:"), text: "销售群的话" });
await settle();
assert.deepEqual(guideCalls, ["feishu:chat:oc_2", "feishu@sales:chat:oc_1"], "sales 是 oc_1 的主人, 且在实例 allowFrom 里 → 处理");
await ops.emitMessage({ addr: { kind: "group", chat: "oc_9" }, sender: alice("feishu@ops:"), text: "运营群的话" });
await settle();
assert.equal(guideCalls.length, 2, "ops 的 feishu@ops:ou_alice 不在任何名单里 → 不处理");
assert.ok(texts(ops).some((t) => t.includes("未授权")), "回一句未授权 (带命名账号的 id, 人照抄进 allowFrom 即可)");
assert.ok(texts(ops).some((t) => t.includes("feishu@ops:ou_alice")));

// 3. 同群冲突: 通过了准入的非主人账号 (team / 默认) 在 sales 已占的 oc_1 里发话 → 丢弃, 不进处理, 在各自账号的群里只提示一次;
//    没通过准入的 (ops) 既不被提示也不触发提示 (未授权的人拿不到「谁在接待」这种信息)
const before = guideCalls.length;
await team.emitMessage({ addr: { kind: "group", chat: "oc_1" }, sender: alice("feishu@team:"), text: "第一句" });
await team.emitMessage({ addr: { kind: "group", chat: "oc_1" }, sender: alice("feishu@team:"), text: "第二句" });
await def.emitMessage({ addr: { kind: "group", chat: "oc_1" }, sender: alice("feishu:"), text: "默认账号也来凑" });
await ops.emitMessage({ addr: { kind: "group", chat: "oc_1" }, sender: alice("feishu@ops:"), text: "未授权的人" });
await settle();
assert.equal(guideCalls.length, before, "非主人账号的人话不落账 / 不唤醒 / 不进引导");
const hint = (t: string) => t.includes("已由 bot 飞书·sales 接待");
assert.equal(texts(team).filter(hint).length, 1, "team 在 oc_1 里只收到一次提示 (两句话)");
assert.equal(texts(def).filter(hint).length, 1, "默认账号同理, 各自一次");
assert.equal(texts(sales).filter(hint).length, 0, "主人那边不被提示");
assert.equal(texts(ops).filter(hint).length, 0, "未授权者不触发提示");
assert.equal(store.get("feishu@ops:chat:oc_1")?.msgs.length, 0, "被挡的话没有落进 ops 的 room 账本");

// 3b. 空窗竞态: oc_7 账本里还没有任何 room, 两路首句在同一个同步段里到达 → 先到的占位放行, 后到的按非主人处理
assert.equal(chatOwnerIn(store, "feishu:chat:oc_7"), undefined);
const g0 = guideCalls.length;
void sales.emitMessage({ addr: { kind: "group", chat: "oc_7" }, sender: alice("feishu@sales:"), text: "并发一" });
void team.emitMessage({ addr: { kind: "group", chat: "oc_7" }, sender: alice("feishu@team:"), text: "并发二" });
await settle();
assert.deepEqual(guideCalls.slice(g0), ["feishu@sales:chat:oc_7"], "两路并发: 一放一挡 (没有各建一个 room)");
assert.equal(texts(team).filter((t) => t.includes("接待")).length, 2, "team 在 oc_7 也收到一次提示 (共两个群各一次)");

// 4. DM 不冲突: ops 的单聊照常处理 (/help 免准入, 答复落在 ops 自己的 outbox)
await ops.emitMessage({ addr: { kind: "direct", chat: "ou_alice" }, isDm: true, sender: alice("feishu@ops:"), text: "/help" });
await settle();
assert.ok(texts(ops).some((t) => t.includes("agentteam 命令")), "单聊不参与同群归属");

// 5. 另一个 kind (slack) 与飞书互不相干: 同样的 oc_1 / 无主人, 照常处理
await slack.emitMessage({ addr: { kind: "group", chat: "oc_1" }, sender: alice("slack:"), text: "slack 里" });
await settle();
assert.ok(guideCalls.includes("slack:chat:oc_1"), "slack 的 oc_1 不受飞书主人影响");

// 6. 点击 / 句柄回到原账号: sales 发的卡, 点击事件带 account=sales, 经 cardPort 改卡只落在 sales
const cardPort = cardPortOfRegistry(registry);
const card: Card = { id: "card-1", title: "审批", body: "x", buttons: [{ key: "allow", label: "允许", style: "primary" }] } as never;
assert.equal((await cardPort.sendCard("feishu@sales:chat:oc_1", card)).ok, true);
assert.equal((await cardPort.sendCard("feishu:chat:oc_1", { ...card, id: "card-2" })).ok, true);
await sales.emitClick(card, "allow");
const click = actions.find((a) => a.card === "card-1")!;
assert.equal(click.account, "sales"); assert.equal(click.transport, "feishu");
assert.equal(await cardPort.updateCard(click, { ...card, title: "已允许" }), true, "改卡找回 sales 实例");
assert.equal(await cardPort.updateCard({ ...click, account: undefined }, { ...card, title: "串了" }), false, "同一张卡按默认实例找 = 找不到 (没有串到别的账号)");
assert.equal((await cardPort.replyAt(click, { md: "收到" })).ok, true);
assert.ok(texts(sales).includes("收到"), "回话落在点击来自的账号");
assert.ok(!texts(def).includes("收到") && !texts(ops).includes("收到"));
await registry.stop();
console.log("multi-account-integration.test.ts ok");
