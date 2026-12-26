// `corps init` 接命名企微 bot: 纯核心 (shared/init-plan.ts) —— 补丁落点 / 前缀校验 / botId 去重 / 幂等 / 暗号目标 / 非交互 flags。
// 运行: npx tsx tests/wecom-multi-init.test.ts
import assert from "node:assert/strict";
import { ConfigSchema } from "../shared/config.js";
import { configuredLabels, endpointFromFlags, planEndpoints, type EndpointInput, type ExistingFiles, type Plan } from "../shared/init-plan.js";
import { previewPatch } from "../shared/config-writer.js";
import { parse as parseJsonc } from "jsonc-parser";

const EMPTY: ExistingFiles = { config: {}, secrets: {} };
const ok = (p: Plan): Extract<Plan, { ok: true }> => { assert.ok(p.ok, p.ok ? "" : p.errors.join("; ")); return p as Extract<Plan, { ok: true }>; };
const apply = (e: ExistingFiles, p: Extract<Plan, { ok: true }>): ExistingFiles => ({
  config: parseJsonc(previewPatch(JSON.stringify(e.config), p.config)) as Record<string, unknown>,
  secrets: parseJsonc(previewPatch(JSON.stringify(e.secrets), p.secrets)) as Record<string, unknown>,
});
const named = (account: string, over: Partial<Extract<EndpointInput, { kind: "wecom" }>> = {}): EndpointInput => ({ kind: "wecom", account, botId: `aib${account}`, secret: `sec-${account}`, ...over });

// 默认 bot + 命名 bot 一起配: 默认写顶层 bot (凭据进 secrets), 命名写 transports.accounts.<名> (kind 在 config, 凭据进 secrets)
{
  const p = ok(planEndpoints(EMPTY, [{ kind: "wecom", botId: "aibDEF", secret: "sd" }, named("b2", { allowFrom: ["wecom@b2:bob"], approvers: ["wecom@b2:bob"] })]));
  assert.deepEqual(p.outcomes.map((o) => `${o.label}:${o.action}`), ["wecom:added", "wecom@b2:added"]);
  const after = apply(EMPTY, p);
  assert.equal((after.secrets as any).bot.botId, "aibDEF"); assert.equal((after.secrets as any).transports.accounts.b2.botId, "aibb2"); assert.equal((after.secrets as any).transports.accounts.b2.secret, "sec-b2");
  assert.equal((after.config as any).transports.accounts.b2.kind, "wecom"); assert.deepEqual((after.config as any).transports.accounts.b2.allowFrom, ["wecom@b2:bob"]);
  assert.equal((after.config as any).transports.accounts.b2.secret, undefined, "凭据不进主配置");
  assert.deepEqual(configuredLabels(after), ["wecom", "wecom@b2"]);
  // 合并后的配置过 schema, 且就是 daemon 会读到的形状
  const cfg = ConfigSchema.parse({ ...JSON.parse(JSON.stringify(after.config)), ...{} , bot: (after.secrets as any).bot, transports: { accounts: { b2: { ...(after.config as any).transports.accounts.b2, ...(after.secrets as any).transports.accounts.b2 } } } });
  assert.equal(cfg.transports.accounts.b2!.kind, "wecom");
  // 两个实例都没有人 → 各自一条暗号, 键 wecom / wecom#b2 (名单里有人的才不用认领)
  assert.deepEqual(p.admission.targets.map((t) => t.key), ["wecom"], "b2 写了 allowFrom = 有人, 不用暗号; 默认 bot 名单空要暗号");
}
// 命名企微没写名单 → 暗号目标是 wecom#b2 (transport wecom + account b2), 默认 bot 名单里的老式无前缀项不算它的人
{
  const e0: ExistingFiles = { config: { wrc: { allowFrom: ["user:alice"] } }, secrets: { bot: { botId: "aibDEF", secret: "sd" } } };
  const p = ok(planEndpoints(e0, [named("b2")]));
  assert.deepEqual(p.admission.targets.map((t) => [t.key, t.transport, t.account]), [["wecom#b2", "wecom", "b2"]]);
  assert.equal(p.admission.mode, "claim");
  // 反过来: 只有命名 bot 的名单有人, 默认 bot 名单仍空 → 默认 bot 要暗号 (wecom@b2:bob 不算默认位的人)
  const e1: ExistingFiles = { config: { transports: { accounts: { b2: { kind: "wecom", allowFrom: ["wecom@b2:bob"] } } } }, secrets: { transports: { accounts: { b2: { botId: "aibb2", secret: "s" } } } } };
  const p1 = ok(planEndpoints(e1, [{ kind: "wecom", botId: "aibDEF", secret: "sd" }]));
  assert.deepEqual(p1.admission.targets.map((t) => t.key), ["wecom"]);
}
// 校验: 账号名 / 前缀 / botId 重复 / 空凭据 / 同批跨平台撞名
assert.equal(planEndpoints(EMPTY, [named("default")]).ok, false); assert.equal(planEndpoints(EMPTY, [named("Bad Name")]).ok, false);
assert.equal(planEndpoints(EMPTY, [named("b2", { allowFrom: ["bob"] })]).ok, false, "名单项缺本账号前缀 = 配完没人能说话");
assert.equal(planEndpoints(EMPTY, [named("b2", { allowFrom: ["wecom@b3:bob"] })]).ok, false);
assert.equal(planEndpoints(EMPTY, [named("b2", { botId: "" })]).ok, false); assert.equal(planEndpoints(EMPTY, [named("b2", { secret: "" })]).ok, false);
{
  const dupDef = planEndpoints({ config: {}, secrets: { bot: { botId: "aibX", secret: "s" } } }, [named("b2", { botId: "aibX" })]);
  assert.ok(!dupDef.ok && /重复/.test(dupDef.errors.join()), "与默认 bot 同 botId 拒绝");
  const dupNamed = planEndpoints(EMPTY, [named("b2", { botId: "aibX" }), named("b3", { botId: "aibX" })]);
  assert.equal(dupNamed.ok, false, "同批两个命名 bot 同 botId 也要拒绝");
}
assert.equal(planEndpoints(EMPTY, [named("b2"), named("b2")]).ok, false, "同批重复");
assert.equal(planEndpoints(EMPTY, [named("sales"), { kind: "slack", account: "sales", botToken: "xoxb-1", appToken: "xapp-1" }]).ok, false, "账号名跨平台撞名");
{
  const e = apply(EMPTY, ok(planEndpoints(EMPTY, [{ kind: "slack", account: "sales", botToken: "xoxb-1", appToken: "xapp-1" }])));
  assert.equal(planEndpoints(e, [named("sales")]).ok, false, "已被 slack 账号占用");
}
// 幂等 / 覆盖
{
  const e = apply(EMPTY, ok(planEndpoints(EMPTY, [{ kind: "wecom", botId: "aibDEF", secret: "sd" }, named("b2")])));
  const again = ok(planEndpoints(e, [named("b2")]));
  assert.deepEqual(again.outcomes.map((o) => o.action), ["unchanged"]); assert.equal(again.config.length + again.secrets.length, 0);
  const other = ok(planEndpoints(e, [named("b2", { secret: "new" })]));
  assert.equal(other.outcomes[0]!.action, "skipped", "凭据不同, 没给 overwrite = 跳过");
  const over = ok(planEndpoints(e, [named("b2", { secret: "new" })], { overwrite: true }));
  assert.equal(over.outcomes[0]!.action, "updated"); assert.equal((apply(e, over).secrets as any).transports.accounts.b2.secret, "new");
}
// 默认企微的行为不变: 已配置 + 不同凭据 + 没 overwrite = 跳过, 提示里说清「再接一个要用账号名」
{
  const e: ExistingFiles = { config: {}, secrets: { bot: { botId: "aibDEF", secret: "sd" } } };
  const p = ok(planEndpoints(e, [{ kind: "wecom", botId: "aibNEW", secret: "sn" }]));
  assert.equal(p.outcomes[0]!.action, "skipped"); assert.match(p.outcomes[0]!.note ?? "", /账号名/);
}
// 非交互 flags: 企微加 --account 即命名账号 (allowFrom / approvers 随带); 不带 --account 的形状一字不变
{
  const env = (m: Record<string, string>) => (n: string): string | undefined => m[n];
  assert.deepEqual(endpointFromFlags({ endpoint: "wecom", "bot-id": "B", account: "b2", "allow-from": "wecom@b2:bob" }, env({ WECOM_SECRET: "S" })),
    { ok: true, input: { kind: "wecom", account: "b2", botId: "B", secret: "S", allowFrom: ["wecom@b2:bob"], approvers: [] } });
  assert.deepEqual(endpointFromFlags({ endpoint: "wecom", "bot-id": "B" }, env({ WECOM_SECRET: "S" })), { ok: true, input: { kind: "wecom", botId: "B", secret: "S" } });
  assert.equal(endpointFromFlags({ endpoint: "weixin", account: "x" }, env({})).ok, false);
}
console.log("wecom-multi-init.test.ts ok");
