// 多账号接入层 N1: registry 按实例键 (instanceKey) 注册 / 分路 / 启停; 外加 secrets 按账号名深合并。
//   契约 docs/evolve/multi-account-transport.md §2; 假传输带 account 选项, 房间前缀 = nsPrefix(kind, account)。
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HumanLine, InboundSink, Transport } from "../shared/transport.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { createFakeTransport } from "./support/fake-transport.js";

const mk = (id: "feishu" | "slack", account?: string) => createFakeTransport({ id, ...(account ? { account } : {}) });
const feishu = mk("feishu"), feishuSales = mk("feishu", "sales"), feishuOps = mk("feishu", "ops"), slack = mk("slack");
const wecomStub = { ...mk("feishu").transport, id: "wecom", owns: () => true } as unknown as Transport;

const reg = createTransportRegistry();
for (const r of [wecomStub, feishu.transport, feishuSales.transport, feishuOps.transport, slack.transport]) reg.register(r);

// ── 重复 key 抛错; 同 kind 不同账号 / 不同 kind 同账号名都不冲突 ──
assert.throws(() => reg.register(mk("feishu", "sales").transport), /feishu#sales/);
assert.throws(() => reg.register(mk("feishu").transport), /already registered: feishu/);
assert.doesNotThrow(() => createTransportRegistry().register(mk("slack", "sales").transport));

// ── byId 缺省 default / byKey ──
assert.equal(reg.byId("feishu"), feishu.transport, "byId 缺省 = default 账号");
assert.equal(reg.byId("feishu", "default"), feishu.transport);
assert.equal(reg.byId("feishu", "sales"), feishuSales.transport);
assert.equal(reg.byId("slack", "sales"), undefined, "没注册的 (kind, account) = undefined");
assert.equal(reg.byKey("feishu#ops"), feishuOps.transport);
assert.equal(reg.byKey("feishu"), feishu.transport);
assert.equal(reg.byKey("slack#sales"), undefined);

// ── of(room): 前缀+账号段互斥; 默认实例 id 不变; 其余落企微; 不绑传输的没有 ──
assert.equal(feishu.rooms.group, "feishu:chat:oc_1", "默认实例 room id 与老版本一字不变");
assert.equal(feishuSales.rooms.group, "feishu@sales:chat:oc_1");
assert.equal(reg.of("feishu:chat:oc_1"), feishu.transport);
assert.equal(reg.of("feishu@sales:chat:oc_1"), feishuSales.transport);
assert.equal(reg.of("feishu@ops:thread:oc_1/r1"), feishuOps.transport);
assert.equal(reg.of("feishu@sales:user:ou_x"), feishuSales.transport);
assert.equal(reg.of("slack:chat:C1"), slack.transport);
// wecom 多账号起 (0.3.0): 带 `@账号` 前缀却没有实例认领的 room 不再兜底到默认企微 (会静默发进另一个 bot), 专测见 tests/wecom-multi.test.ts
assert.equal(reg.of("feishu@nobody:chat:oc_1"), undefined, "没有这个账号的命名前缀 → undefined, 绝不串到别的飞书账号, 也不落默认企微");
assert.equal(reg.of("chat:wrABC"), reg.byId("wecom" as never));
assert.equal(reg.of("dm:w000000000001|w000000000002"), undefined);

// ── 出站按实例分路: 同一句话发进各自账号的 outbox ──
await reg.send("feishu@sales:chat:oc_1", { md: "to sales" });
await reg.send("feishu:chat:oc_1", { md: "to default" });
assert.deepEqual(feishuSales.outbox.map((o) => o.kind === "text" && o.text), ["to sales"]);
assert.deepEqual(feishu.outbox.map((o) => o.kind === "text" && o.text), ["to default"]);
assert.equal(feishuOps.outbox.length, 0);

// ── roomOfLine 按 (transport, account) 分流 ──
const lines: HumanLine[] = [];
const events: string[] = [];
const sink: InboundSink = {
  message: (l) => lines.push(l),
  action: () => undefined,
  lifecycle: (e) => events.push(`${e.transport}${e.account ? `#${e.account}` : ""}:${e.state}`),
};
await reg.start(sink, { except: ["wecom"] });
await feishuSales.emitMessage();
await feishu.emitMessage();
await feishuOps.emitMessage({ text: "ops" });
assert.deepEqual(lines.map((l) => l.account), ["sales", undefined, "ops"], "默认账号的入站行不带 account");
assert.deepEqual(lines.map((l) => reg.roomOfLine(l)), ["feishu@sales:chat:oc_1", "feishu:chat:oc_1", "feishu@ops:chat:oc_1"]);
// 同一个原生 addr, 账号不同 → room 不同 (不能落到 default 实例上)
assert.equal(reg.roomOfLine({ ...lines[0]!, account: undefined }), "feishu:chat:oc_1");
assert.equal(reg.roomOfLine({ ...lines[0]!, account: "ghost" }), undefined, "没注册的账号 = 无 room");

// ── status 键 = instanceKey ──
assert.deepEqual(Object.keys(reg.status()).sort(), ["feishu", "feishu#ops", "feishu#sales", "slack", "wecom"].sort());
assert.equal(reg.status()["feishu#sales"]!.up, true);
await reg.stop();
assert.equal(reg.status()["feishu#sales"]!.up, false);

// ── start 的 only / except: 认 kind (整类) 也认 instanceKey ──
const fresh = () => {
  const r = createTransportRegistry();
  const ts = [mk("feishu"), mk("feishu", "sales"), mk("feishu", "ops"), mk("slack")];
  ts.forEach((t) => r.register(t.transport));
  return r;
};
const upKeys = (r: ReturnType<typeof createTransportRegistry>): string[] =>
  Object.entries(r.status()).filter(([, s]) => s.up).map(([k]) => k).sort();
const quiet: InboundSink = { message: () => undefined, action: () => undefined, lifecycle: () => undefined };
let r = fresh(); await r.start(quiet, { only: ["feishu#sales"] });
assert.deepEqual(upKeys(r), ["feishu#sales"], "only 单实例");
r = fresh(); await r.start(quiet, { only: ["feishu"] });
assert.deepEqual(upKeys(r), ["feishu", "feishu#ops", "feishu#sales"], "only 整类 = 该 kind 的所有账号");
r = fresh(); await r.start(quiet, { except: ["feishu#ops", "slack"] });
assert.deepEqual(upKeys(r), ["feishu", "feishu#sales"], "except 可混用 instanceKey 与 kind");
r = fresh(); await r.start(quiet);
assert.equal(upKeys(r).length, 4, "缺省全起");

// ── secrets 按账号名深合并: accounts.sales.appSecret 只在 secrets.json 里也能合出完整配置 ──
const dir = mkdtempSync(join(tmpdir(), "acct-secrets-"));
const prevHome = process.env.CORPS_HOME;
try {
  process.env.CORPS_HOME = dir;
  const cfgPath = join(dir, "config.jsonc");
  writeFileSync(cfgPath, `{ // appSecret 故意不写, 在 secrets.json
    "bot": { "botId": "b", "secret": "s" },
    "transports": { "accounts": { "sales": { "kind": "feishu", "appId": "cli_sales" }, "ops": { "kind": "slack", "botToken": "xoxb-1" } } } }`);
  writeFileSync(join(dir, "secrets.json"), JSON.stringify({ transports: { accounts: { sales: { appSecret: "sec-sales" }, ops: { appToken: "xapp-1" } } } }));
  const { loadConfig } = await import("../shared/config.js");
  assert.throws(() => { writeFileSync(join(dir, "secrets.json"), "{}"); loadConfig(cfgPath); }, /appSecret/, "没有 secrets 时缺凭据 = 校验失败 (反证合并确实起作用)");
  writeFileSync(join(dir, "secrets.json"), JSON.stringify({ transports: { accounts: { sales: { appSecret: "sec-sales" }, ops: { appToken: "xapp-1" } } } }));
  const { transports } = loadConfig(cfgPath).config;
  assert.deepEqual(
    { appId: (transports.accounts.sales as { appId: string }).appId, appSecret: (transports.accounts.sales as { appSecret: string }).appSecret },
    { appId: "cli_sales", appSecret: "sec-sales" }, "config 给 appId, secrets 给 appSecret, 按账号名合成一条");
  assert.equal((transports.accounts.ops as { botToken: string }).botToken, "xoxb-1");
  assert.equal((transports.accounts.ops as { appToken: string }).appToken, "xapp-1");
  assert.equal(transports.accounts.sales!.kind, "feishu");
} finally {
  if (prevHome === undefined) delete process.env.CORPS_HOME; else process.env.CORPS_HOME = prevHome;
  rmSync(dir, { recursive: true, force: true });
}
console.log("transport-registry-accounts.test.ts ok");
