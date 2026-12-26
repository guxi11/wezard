// corps init 选端点的纯核心: 「选择 + 现有 config/secrets → 补丁」, 不联网不碰盘。
import assert from "node:assert/strict";
import { parse as parseJsonc } from "jsonc-parser";
import { previewPatch } from "../shared/config-writer.js";
import { accountNameError, appIdError, configuredLabels, endpointFromFlags, listPrefixError, parseList, planEndpoints, type EndpointInput, type ExistingFiles } from "../shared/init-plan.js";
import { endpointLines, endpointViews } from "../shared/transport-view.js";
import { ConfigSchema } from "../shared/config.js";

const APP = "cli_0123456789abcdef";
const APP2 = "cli_fedcba9876543210";
const EMPTY: ExistingFiles = { config: {}, secrets: {} };
const feishu = (o: Partial<Extract<EndpointInput, { kind: "feishu" }>> = {}): EndpointInput => ({ kind: "feishu", appId: APP, appSecret: "S1", ...o });
const slack = (o: Partial<Extract<EndpointInput, { kind: "slack" }>> = {}): EndpointInput => ({ kind: "slack", botToken: "xoxb-1", appToken: "xapp-1", ...o });

/** 把计划写进 (文本) 文件再解析回来 —— 与 init 落盘同一条 previewPatch 路径, 并检验合并后的 config 过 schema。 */
const apply = (e: ExistingFiles, plan: Extract<ReturnType<typeof planEndpoints>, { ok: true }>): ExistingFiles => ({
  config: parseJsonc(previewPatch(JSON.stringify(e.config), plan.config)) as Record<string, unknown>,
  secrets: parseJsonc(previewPatch(JSON.stringify(e.secrets), plan.secrets)) as Record<string, unknown>,
});
const ok = (p: ReturnType<typeof planEndpoints>): Extract<ReturnType<typeof planEndpoints>, { ok: true }> => {
  assert.ok(p.ok, p.ok ? "" : p.errors.join("; "));
  return p;
};

// ① 多选: 企微 + 飞书 + Slack + 微信 一次落齐; 凭据只进 secrets, 非凭据进 config
{
  const p = ok(planEndpoints(EMPTY, [
    { kind: "wecom", botId: "B1", secret: "WS" }, feishu({ domain: "lark" }), slack(), { kind: "weixin" },
  ]));
  const after = apply(EMPTY, p);
  assert.deepEqual(after.secrets, { bot: { botId: "B1", secret: "WS" }, transports: { feishu: { appId: APP, appSecret: "S1" }, slack: { botToken: "xoxb-1", appToken: "xapp-1" } } });
  assert.deepEqual(after.config, { bot: { websocketUrl: "wss://openws.work.weixin.qq.com" }, transports: { feishu: { domain: "lark" } }, weixin: { enabled: true } });
  assert.deepEqual(p.outcomes.map((o) => `${o.label}:${o.action}`), ["wecom:added", "feishu:added", "slack:added", "weixin:added"]);
  assert.deepEqual(configuredLabels(after), ["wecom", "feishu", "slack", "weixin"]);
  // 合并后的 config 能过 schema (daemon 就是这样读的)
  const merged = ConfigSchema.parse({ ...after.config, bot: { ...(after.config.bot as object), ...(after.secrets.bot as object) }, transports: { ...(after.config.transports as object), feishu: { ...(after.config.transports as any).feishu, ...(after.secrets.transports as any).feishu }, slack: (after.secrets.transports as any).slack } });
  assert.equal(merged.transports.feishu?.domain, "lark");
}

// ② 已配置: 同凭据 = unchanged (无补丁); 不同凭据且未 overwrite = skipped (无补丁, 带说明); overwrite = updated
{
  const first = ok(planEndpoints(EMPTY, [feishu(), { kind: "wecom", botId: "B1", secret: "WS" }]));
  const cur = apply(EMPTY, first);
  const same = ok(planEndpoints(cur, [feishu(), { kind: "wecom", botId: "B1", secret: "WS" }]));
  assert.deepEqual(same.outcomes.map((o) => o.action), ["unchanged", "unchanged"]);
  assert.deepEqual([same.config, same.secrets], [[], []]);
  const other = ok(planEndpoints(cur, [feishu({ appId: APP2, appSecret: "S2" }), { kind: "wecom", botId: "B2", secret: "W2" }]));
  assert.deepEqual(other.outcomes.map((o) => o.action), ["skipped", "skipped"]);
  assert.match(other.outcomes[1]!.note ?? "", /只支持一个企微 bot/);
  assert.deepEqual([other.config, other.secrets], [[], []]);
  const over = ok(planEndpoints(cur, [feishu({ appId: APP2, appSecret: "S2" })], { overwrite: true }));
  assert.deepEqual(over.outcomes.map((o) => o.action), ["updated"]);
  assert.equal(apply(cur, over).secrets.transports && (apply(cur, over).secrets.transports as any).feishu.appId, APP2);
}

// ③ 命名账号: kind 写 config, 凭据写 secrets, allowFrom / approvers 进 config 且带账号前缀; 与默认实例并存
{
  const e = apply(EMPTY, ok(planEndpoints(EMPTY, [feishu()])));
  const p = ok(planEndpoints(e, [feishu({ account: "sales", appId: APP2, appSecret: "S2", allowFrom: ["feishu@sales:ou_a"], approvers: ["feishu@sales:ou_a"] }), slack({ account: "ops" })]));
  const after = apply(e, p);
  assert.deepEqual((after.config.transports as any).accounts, {
    sales: { kind: "feishu", domain: "feishu", allowFrom: ["feishu@sales:ou_a"], approvers: ["feishu@sales:ou_a"] },
    ops: { kind: "slack" },
  });
  assert.deepEqual((after.secrets.transports as any).accounts, {
    sales: { appId: APP2, appSecret: "S2" },
    ops: { botToken: "xoxb-1", appToken: "xapp-1" },
  });
  assert.deepEqual(configuredLabels(after), ["feishu", "feishu@sales", "slack@ops"]);
  // 默认实例原样不动
  assert.equal((after.secrets.transports as any).feishu.appId, APP);
}

// ④ 非法输入: 账号名 / appId / 前缀 / 令牌形状 / 空 secret; 全部报错且不产出补丁
{
  for (const bad of ["default", "Sales", "1abc", "a".repeat(21), "has space", "a:b"]) {
    const p = planEndpoints(EMPTY, [feishu({ account: bad })]);
    assert.equal(p.ok, false, `账号名 ${bad} 应被拒`);
    assert.ok(accountNameError(bad), bad);
  }
  assert.equal(accountNameError("sales_2"), undefined);
  assert.ok(appIdError("cli_xyz"));
  assert.ok(appIdError("app_0123456789abcdef"));
  assert.equal(appIdError(APP), undefined);
  const badId = planEndpoints(EMPTY, [feishu({ appId: "cli_short" })]);
  assert.ok(!badId.ok && /cli_/.test(badId.errors[0]!));
  // 命名账号写了不带本账号前缀的 id (老全局名字对命名账号不生效)
  const noPrefix = planEndpoints(EMPTY, [feishu({ account: "sales", allowFrom: ["feishu:ou_a"] })]);
  assert.ok(!noPrefix.ok && /缺少本账号前缀 feishu@sales:/.test(noPrefix.errors[0]!));
  const defPrefix = planEndpoints(EMPTY, [feishu({ approvers: ["slack:U1"] })]);
  assert.ok(!defPrefix.ok && /feishu:/.test(defPrefix.errors[0]!));
  assert.equal(planEndpoints(EMPTY, [slack({ botToken: "xapp-x" })]).ok, false);
  assert.equal(planEndpoints(EMPTY, [feishu({ appSecret: "" })]).ok, false);
  assert.equal(planEndpoints(EMPTY, [{ kind: "wecom", botId: "", secret: "x" }]).ok, false);
  // 同批重复 / 微信不支持账号 (企微自 0.3.0 起可有命名账号, 见 tests/wecom-multi-init.test.ts)
  assert.equal(planEndpoints(EMPTY, [feishu(), feishu({ appSecret: "other" })]).ok, false);
  assert.equal(planEndpoints(EMPTY, [{ kind: "weixin", account: "x" } as unknown as EndpointInput]).ok, false);
  // 账号名被另一个 kind 占用
  const e = apply(EMPTY, ok(planEndpoints(EMPTY, [slack({ account: "sales" })])));
  const clash = planEndpoints(e, [feishu({ account: "sales" })]);
  assert.ok(!clash.ok && /已被一个 slack 账号占用/.test(clash.errors[0]!));
}

// ⑤ 幂等重跑: 同一批输入连跑两次, 第二次零补丁、全 unchanged; allowFrom 追加是并集不重复
{
  const inputs = [feishu({ account: "sales", allowFrom: ["feishu@sales:ou_a"], approvers: ["feishu@sales:ou_a"] }), slack(), { kind: "weixin" } as EndpointInput, { kind: "wecom", botId: "B", secret: "S" } as EndpointInput];
  const e1 = apply(EMPTY, ok(planEndpoints(EMPTY, inputs)));
  const again = ok(planEndpoints(e1, inputs));
  assert.deepEqual(again.outcomes.map((o) => o.action), ["unchanged", "unchanged", "unchanged", "unchanged"]);
  assert.deepEqual([again.config, again.secrets], [[], []]);
  const more = ok(planEndpoints(e1, [feishu({ account: "sales", allowFrom: ["feishu@sales:ou_a", "feishu@sales:ou_b"] })]));
  assert.deepEqual((apply(e1, more).config.transports as any).accounts.sales.allowFrom, ["feishu@sales:ou_a", "feishu@sales:ou_b"]);
  assert.deepEqual(more.secrets, [], "凭据没变就不写 secrets");
}

// ⑥ 首次准入引导 (docs/claim.md: 每个实例各一条暗号, 名单里已有人的实例不用认领)
{
  // 只选飞书、没给名单 → 飞书这个实例要认领
  const only = ok(planEndpoints(EMPTY, [feishu()]));
  assert.equal(only.admission.mode, "claim");
  assert.deepEqual(only.admission.targets, [{ label: "feishu", key: "feishu", transport: "feishu" }]);
  assert.match(only.admission.lines.join("\n"), /单聊.*暗号/);
  // 命名账号: 实例键 feishu#sales, 提示不会自动认领
  const named = ok(planEndpoints(EMPTY, [feishu({ account: "sales" })]));
  assert.deepEqual(named.admission.targets, [{ label: "feishu@sales", key: "feishu#sales", transport: "feishu", account: "sales" }]);
  assert.match(named.admission.lines.join("\n"), /不会自动认领/);
  // 本实例名单里有人 → 不必认领 (带审批人则没有「无审批去处」提示)
  const explicit = ok(planEndpoints(EMPTY, [feishu({ allowFrom: ["feishu:ou_a"], approvers: ["feishu:ou_a"] })]));
  assert.equal(explicit.admission.mode, "explicit");
  assert.deepEqual(explicit.admission.targets, []);
  assert.doesNotMatch(explicit.admission.lines.join("\n"), /没有审批卡去处/);
  // 只给 allowFrom 没给审批去处: 不必认领 (有人了), 但提醒审批卡没处发
  const noCards = ok(planEndpoints(EMPTY, [feishu({ allowFrom: ["feishu:ou_a"] })]));
  assert.equal(noCards.admission.mode, "explicit");
  assert.match(noCards.admission.lines.join("\n"), /没有审批卡去处: feishu/);
  // 微信单独选 = 配完没人能说话 → 拒绝; 配合一个已配置的端点则可, 且微信不算认领目标
  const wxOnly = planEndpoints(EMPTY, [{ kind: "weixin" }]);
  assert.ok(!wxOnly.ok && /微信不能单独使用/.test(wxOnly.errors[0]!));
  const withFeishu = apply(EMPTY, ok(planEndpoints(EMPTY, [feishu()])));
  assert.ok(planEndpoints(withFeishu, [{ kind: "weixin" }]).ok);
  assert.deepEqual(ok(planEndpoints(withFeishu, [{ kind: "weixin" }])).admission.targets.map((t) => t.key), ["feishu"]);
}

// ⑦ 小工具
assert.deepEqual(parseList(" a, b  c,,a "), ["a", "b", "c"]);
assert.deepEqual(parseList(undefined), []);

// ⑧ /status 的端点视图: 没配的端点标未配置 (不算断线); 命名账号拆出 kind / account
{
  const v = endpointViews(
    { wecom: { up: false }, weixin: { up: true }, feishu: { up: true }, "feishu#sales": { up: false }, "slack#ops": { up: true } },
    { wecom: false, weixin: false },
  );
  assert.deepEqual(v.wecom, { kind: "wecom", account: "default", configured: false, up: false });
  assert.equal(v.weixin!.up, false, "未开启的微信不会显示已连接");
  assert.deepEqual(v["feishu#sales"], { kind: "feishu", account: "sales", configured: true, up: false });
  assert.equal(v["slack#ops"]!.up, true);
  assert.deepEqual(endpointLines(v), ["wecom  未配置", "weixin  未配置", "feishu  已连接", "feishu#sales  未连接", "slack#ops  已连接"]);
  assert.equal(endpointViews({ wecom: { up: true } }, { wecom: true, weixin: false }).wecom!.up, true);
}

// ⑨ 只接飞书: 企微凭据可省, config 仍过 schema
{
  const c = ConfigSchema.parse({});
  assert.equal(c.bot.botId, "");
  assert.equal(c.bot.websocketUrl, "wss://openws.work.weixin.qq.com");
}

// ⑩ 准入逐实例看: 命名账号写了名单, 默认飞书没人 → 只有默认飞书要认领
{
  const p = ok(planEndpoints(EMPTY, [feishu(), feishu({ account: "sales", appId: APP2, allowFrom: ["feishu@sales:ou_a"], approvers: ["feishu@sales:ou_a"] })]));
  assert.equal(p.admission.mode, "claim");
  assert.deepEqual(p.admission.targets.map((t) => t.key), ["feishu"]);
  assert.match(p.admission.lines.join("\n"), /已有放行名单、不必认领: feishu@sales/);
  // 全局名单: 企微看无前缀项; 飞书 / Slack 只认带自己前缀的项 (全局的 user:u1 管不到飞书)
  const g: ExistingFiles = { config: { wrc: { allowFrom: ["user:u1", "feishu:ou_1"] }, defaultChat: "user:u1" }, secrets: {} };
  assert.deepEqual(ok(planEndpoints(g, [feishu(), slack({ account: "ops" }), { kind: "wecom", botId: "B", secret: "S" }])).admission.targets.map((t) => t.key), ["slack#ops"]);
  // `all` 对谁都算有人
  const all: ExistingFiles = { config: { wrc: { allowFrom: ["all"] } }, secrets: {} };
  assert.equal(ok(planEndpoints(all, [feishu(), slack()])).admission.mode, "explicit");
  // 企微没有实例名单: 靠全局无前缀项
  assert.deepEqual(ok(planEndpoints(EMPTY, [{ kind: "wecom", botId: "B", secret: "S" }])).admission.targets.map((t) => t.key), ["wecom"]);
  assert.equal(ok(planEndpoints({ config: { wrc: { allowFrom: ["user:u1"] } }, secrets: {} }, [{ kind: "wecom", botId: "B", secret: "S" }])).admission.mode, "explicit");
}

// ⑪ 非交互参数 → 输入: secret 只读环境变量, 缺就报错; --domain 校验; 企微 / 微信不收 --account
{
  const env = (m: Record<string, string>) => (n: string) => m[n];
  assert.deepEqual(endpointFromFlags({ endpoint: "feishu", "app-id": APP, domain: "lark", account: "sales", "allow-from": "feishu@sales:ou_a,feishu@sales:ou_b" }, env({ FEISHU_APP_SECRET: "S" })),
    { ok: true, input: { kind: "feishu", account: "sales", appId: APP, appSecret: "S", domain: "lark", allowFrom: ["feishu@sales:ou_a", "feishu@sales:ou_b"], approvers: [] } });
  assert.equal(endpointFromFlags({ endpoint: "feishu", "app-id": APP }, env({})).ok, false, "没有 App Secret 环境变量就不能继续");
  assert.equal(endpointFromFlags({ endpoint: "feishu", "app-id": APP, domain: "cn" }, env({ FEISHU_APP_SECRET: "S" })).ok, false);
  assert.deepEqual(endpointFromFlags({ endpoint: "feishu" }, env({ FEISHU_APP_ID: APP, FEISHU_APP_SECRET: "S" })).ok, true, "App ID 也可从环境变量来");
  assert.deepEqual(endpointFromFlags({ endpoint: "slack" }, env({ SLACK_BOT_TOKEN: "xoxb-1", SLACK_APP_TOKEN: "xapp-1" })),
    { ok: true, input: { kind: "slack", botToken: "xoxb-1", appToken: "xapp-1", allowFrom: [], approvers: [] } });
  assert.equal(endpointFromFlags({ endpoint: "slack" }, env({ SLACK_BOT_TOKEN: "xoxb-1" })).ok, false);
  assert.deepEqual(endpointFromFlags({ endpoint: "wecom", "bot-id": "B" }, env({ WECOM_SECRET: "S" })), { ok: true, input: { kind: "wecom", botId: "B", secret: "S" } });
  assert.equal(endpointFromFlags({ endpoint: "weixin", account: "x" }, env({})).ok, false, "微信只有一份全局配置");
  assert.deepEqual(endpointFromFlags({ endpoint: "weixin" }, env({})), { ok: true, input: { kind: "weixin" } });
  assert.equal(endpointFromFlags({ endpoint: "teams" }, env({})).ok, false);
  assert.equal(endpointFromFlags({}, env({})).ok, false);
  // 交互里的名单校验
  assert.equal(listPrefixError("allowFrom", "feishu", "sales", "feishu@sales:ou_a, feishu@sales:ou_b"), undefined);
  assert.match(listPrefixError("allowFrom", "feishu", "sales", "feishu:ou_a") ?? "", /feishu@sales:/);
  assert.equal(listPrefixError("allowFrom", "slack", undefined, ""), undefined);
}

console.log("init-plan: ok");
