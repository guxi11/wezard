// `corps init` 的「选端点」核心 (纯函数, 不碰盘 / 网 / 终端): 给定已有的 config.jsonc + secrets.json 解析结果与
// 用户要接的端点, 产出对两个文件的补丁 (交给 config-writer 写, 保留注释) + 每个端点的结局 + 首次准入引导。
// 交互与非交互共用这一份: 校验规则 (账号名 / appId / 带前缀的 id)、幂等 (已配置不覆盖)、凭据与非凭据分文件, 只此一处。
//
// 端点 = 企业微信 / 飞书 / 微信 / Slack。企微与微信各只有一份全局配置 (企微多 bot 未实现); 飞书 / Slack 可有默认实例
// + 任意个命名账号 (`transports.accounts.<名>`, 同一平台多个 bot)。
import { ACCOUNT_RE, DEFAULT_ACCOUNT, instanceKey, nsPrefix, validAccountName, type NsKind } from "./account-ns.js";
import { deepMerge } from "./config.js";
import type { JsoncPatch } from "./config-writer.js";

export type EndpointKind = "wecom" | "feishu" | "weixin" | "slack";
export const ENDPOINT_KINDS: readonly EndpointKind[] = ["wecom", "feishu", "weixin", "slack"];
export const ENDPOINT_LABEL: Readonly<Record<EndpointKind, string>> = {
  wecom: "企业微信", feishu: "飞书", weixin: "微信", slack: "Slack",
};

export type EndpointInput =
  | { kind: "wecom"; botId: string; secret: string }
  | { kind: "weixin" }
  | { kind: "feishu"; account?: string; appId: string; appSecret: string; domain?: "feishu" | "lark"; allowFrom?: readonly string[]; approvers?: readonly string[] }
  | { kind: "slack"; account?: string; botToken: string; appToken: string; allowFrom?: readonly string[]; approvers?: readonly string[] };

/** 已有配置: config.jsonc 与 secrets.json 各自解析后的对象 (不合并 —— 补丁要落回各自的文件)。 */
export interface ExistingFiles { config: Record<string, unknown>; secrets: Record<string, unknown> }

export const FEISHU_APP_ID_RE = /^cli_[0-9a-fA-F]{16}$/;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const at = (o: unknown, ...path: string[]): unknown => path.reduce<unknown>((acc, k) => obj(acc)[k], o);

const merged = (e: ExistingFiles): Obj => deepMerge(e.config, e.secrets);

/** 一个端点实例在配置里的位置 (config.jsonc 与 secrets.json 共用同一路径, 深合并后成一份)。 */
const instancePath = (kind: NsKind, account: string): string[] =>
  account === DEFAULT_ACCOUNT ? ["transports", kind] : ["transports", "accounts", account];

/** 已配置的飞书 / Slack 实例 (合并视图): 凭据齐才算; 命名账号的 kind 必须对得上。 */
export const configuredInstance = (e: ExistingFiles, kind: NsKind, account: string = DEFAULT_ACCOUNT): Obj | undefined => {
  const inst = obj(at(merged(e), ...instancePath(kind, account)));
  const credsOk = kind === "feishu" ? !!str(inst.appId) && !!str(inst.appSecret) : !!str(inst.botToken) && !!str(inst.appToken);
  const kindOk = account === DEFAULT_ACCOUNT || inst.kind === kind;
  return credsOk && kindOk ? inst : undefined;
};
export const wecomConfigured = (e: ExistingFiles): boolean => !!str(at(merged(e), "bot", "botId")) && !!str(at(merged(e), "bot", "secret"));
export const weixinConfigured = (e: ExistingFiles): boolean => at(merged(e), "weixin", "enabled") === true;

/** 交互用: 当前已配置的端点实例标签 (`wecom` / `feishu` / `feishu@sales` / `slack` / `weixin`)。 */
export const configuredLabels = (e: ExistingFiles): string[] => [
  ...(wecomConfigured(e) ? ["wecom"] : []),
  ...(configuredInstance(e, "feishu") ? ["feishu"] : []),
  ...Object.entries(obj(at(merged(e), "transports", "accounts"))).flatMap(([name, a]) => {
    const kind = obj(a).kind;
    return (kind === "feishu" || kind === "slack") && configuredInstance(e, kind, name) ? [`${kind}@${name}`] : [];
  }),
  ...(configuredInstance(e, "slack") ? ["slack"] : []),
  ...(weixinConfigured(e) ? ["weixin"] : []),
];

/** 命名账号名校验: 返回错误文案或 undefined。 */
export const accountNameError = (name: string): string | undefined =>
  name === DEFAULT_ACCOUNT ? "账号名不能叫 default (默认实例就是不带账号名的那个)"
  : !ACCOUNT_RE.test(name) ? "账号名要求小写字母开头、≤20 字符的 [a-z0-9_-]"
  : undefined;

export const appIdError = (id: string): string | undefined =>
  FEISHU_APP_ID_RE.test(id) ? undefined : "飞书 App ID 形如 cli_ 后接 16 位十六进制 (开放平台「凭证与基础信息」页)";

/** 逗号 / 空白分隔的名单 → 去空去重。 */
export const parseList = (raw: string | undefined): string[] =>
  [...new Set((raw ?? "").split(/[,\s]+/).map((s) => s.trim()).filter(Boolean))];

/** allowFrom / approvers 的每一项必须带本实例前缀 (默认 `feishu:`, 命名 `feishu@sales:`): 老的全局名字对命名账号不生效, 写错了就是「配完没人能说话」。 */
const prefixErrors = (what: string, list: readonly string[], kind: NsKind, account: string): string[] => {
  const pre = nsPrefix(kind, account);
  return list.filter((x) => !x.startsWith(pre)).map((x) => `${what} 「${x}」缺少本账号前缀 ${pre} (如 ${pre}ou_xxx; 不知道 id 就在该 bot 的聊天里发 /id 取)`);
};

const unionOf = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])];

export type Action = "added" | "updated" | "unchanged" | "skipped";
export interface Outcome { label: string; action: Action; note?: string }

export interface Admission {
  /** claim = 口令认领 (发口令的人成为 defaultChat 并进 allowFrom); explicit = 配置里已显式有人能说话也有发卡去处, 不必认领。 */
  mode: "claim" | "explicit";
  /** 认领口令可发往的端点标签 (已含本次新增与此前已配置的; 微信不算 —— 它的绑定本身要在能说话的端点里发 /wx bind)。 */
  via: string[];
  lines: string[];
}

export type Plan =
  | { ok: true; config: JsoncPatch[]; secrets: JsoncPatch[]; outcomes: Outcome[]; admission: Admission }
  | { ok: false; errors: string[] };

interface Piece { patches: { config: JsoncPatch[]; secrets: JsoncPatch[] }; outcome: Outcome; errors: string[] }
const piece = (outcome: Outcome, config: JsoncPatch[] = [], secrets: JsoncPatch[] = [], errors: string[] = []): Piece =>
  ({ patches: { config, secrets }, outcome, errors });

const planWecom = (e: ExistingFiles, i: Extract<EndpointInput, { kind: "wecom" }>, overwrite: boolean): Piece => {
  const cur = obj(at(merged(e), "bot"));
  const errors = [...(i.botId.trim() ? [] : ["企微 botId 不能为空"]), ...(i.secret ? [] : ["企微 secret 不能为空"])];
  if (errors.length) return piece({ label: "wecom", action: "skipped" }, [], [], errors);
  const same = str(cur.botId) === i.botId && str(cur.secret) === i.secret;
  if (wecomConfigured(e) && same) return piece({ label: "wecom", action: "unchanged" });
  if (wecomConfigured(e) && !overwrite) {
    return piece({ label: "wecom", action: "skipped", note: "企业微信已配置 (目前只支持一个企微 bot); 要换成另一个 bot 请显式改 (交互里选「修改」/ 非交互加 --overwrite)" });
  }
  return piece(
    { label: "wecom", action: wecomConfigured(e) ? "updated" : "added" },
    str(cur.websocketUrl) ? [] : [{ path: ["bot", "websocketUrl"], value: "wss://openws.work.weixin.qq.com" }],
    [{ path: ["bot", "botId"], value: i.botId }, { path: ["bot", "secret"], value: i.secret }],
  );
};

const planWeixin = (e: ExistingFiles): Piece =>
  weixinConfigured(e)
    ? piece({ label: "weixin", action: "unchanged" })
    : piece({ label: "weixin", action: "added", note: "已打开 weixin.enabled; 在已能说话的聊天里发 /wx bind 扫码绑定微信号 (需先重载 daemon)" }, [{ path: ["weixin", "enabled"], value: true }]);

/** 飞书 / Slack 一个实例 (默认或命名)。 */
const planInstance = (e: ExistingFiles, i: Extract<EndpointInput, { kind: "feishu" | "slack" }>, overwrite: boolean, all: ExistingFiles): Piece => {
  // 显式给了账号名 (哪怕写的是 default) 就按命名账号校验: default 是保留名, 默认实例只有「不给账号名」这一种写法。
  const named = !!i.account;
  const account = named ? i.account! : DEFAULT_ACCOUNT;
  const label = named ? `${i.kind}@${account}` : i.kind;
  const errors = [
    ...(named && !validAccountName(account) ? [`${label}: ${accountNameError(account) ?? "账号名不合法"}`] : []),
    ...(i.kind === "feishu"
      ? [...(appIdError(i.appId) ? [`${label}: ${appIdError(i.appId)}`] : []), ...(i.appSecret ? [] : [`${label}: App Secret 不能为空`])]
      : [
          ...(i.botToken.startsWith("xoxb-") ? [] : [`${label}: Bot Token 应以 xoxb- 开头`]),
          ...(i.appToken.startsWith("xapp-") ? [] : [`${label}: App Token 应以 xapp- 开头 (Socket Mode 用)`]),
        ]),
    ...prefixErrors("allowFrom", i.allowFrom ?? [], i.kind, account).map((m) => `${label}: ${m}`),
    ...prefixErrors("approvers", i.approvers ?? [], i.kind, account).map((m) => `${label}: ${m}`),
  ];
  // 账号名被另一个 kind 占了 (feishu 的 sales 与 slack 的 sales 不能并存: 键是账号名)。
  const taken = named ? obj(at(merged(all), "transports", "accounts", account)) : {};
  const clash = named && taken.kind !== undefined && taken.kind !== i.kind;
  if (errors.length || clash) {
    return piece({ label, action: "skipped" }, [], [], [...errors, ...(clash ? [`${label}: 账号名「${account}」已被一个 ${String(taken.kind)} 账号占用, 换个名字`] : [])]);
  }

  const base = instancePath(i.kind, account);
  const cur = configuredInstance(e, i.kind, account);
  const creds: [string, string][] = i.kind === "feishu" ? [["appId", i.appId], ["appSecret", i.appSecret]] : [["botToken", i.botToken], ["appToken", i.appToken]];
  const sameCreds = !!cur && creds.every(([k, v]) => str(cur[k]) === v);
  if (cur && !sameCreds && !overwrite) {
    return piece({ label, action: "skipped", note: `${label} 已配置, 凭据不同 —— 要覆盖请显式改 (交互里选「修改」/ 非交互加 --overwrite)` });
  }
  const curConfigInst = obj(at(e.config, ...base));
  const allow = unionOf(strs(curConfigInst.allowFrom), i.allowFrom ?? []);
  const approvers = unionOf(strs(curConfigInst.approvers), i.approvers ?? []);
  // 飞书 domain: 显式给了就按给的, 没给沿用已有, 新实例写明 feishu (国内版) —— 写出来比靠默认值好读。
  const domain = i.kind === "feishu" ? i.domain ?? (str(cur?.domain) || "feishu") : undefined;
  const config: JsoncPatch[] = [
    ...(named && curConfigInst.kind !== i.kind ? [{ path: [...base, "kind"], value: i.kind }] : []),
    ...(domain !== undefined && (!cur || domain !== (str(cur.domain) || "feishu")) ? [{ path: [...base, "domain"], value: domain }] : []),
    ...(allow.length !== strs(curConfigInst.allowFrom).length ? [{ path: [...base, "allowFrom"], value: allow }] : []),
    ...(approvers.length !== strs(curConfigInst.approvers).length ? [{ path: [...base, "approvers"], value: approvers }] : []),
  ];
  const secrets: JsoncPatch[] = sameCreds ? [] : creds.map(([k, v]) => ({ path: [...base, k], value: v }));
  const action: Action = !cur ? "added" : sameCreds && !config.length ? "unchanged" : "updated";
  return piece({ label, action }, config, secrets);
};

/** 一个端点实例在「配完之后」的配置节 (企微 / 微信没有实例名单, 只吃全局)。 */
const instanceAfter = (after: Obj, label: string): Obj => {
  const [kind, account] = label.split("@");
  return kind === "wecom" || kind === "weixin" ? {} : obj(at(after, ...instancePath(kind as NsKind, account ?? DEFAULT_ACCOUNT)));
};

/** 首次准入: 谁能先说话、审批卡发到哪 (见文件头与 daemon/claim.ts: 口令不看 allowFrom, 任一端点 / 账号都能认领; 命名账号永不自动认领;
 *  任一实例名单非空就不会自动认领默认实例)。逐端点看: 准入 = 全局 allowFrom ∪ 本实例 allowFrom, 发卡去处 = 本实例 approvers 回落全局 approvers / defaultChat;
 *  每个能说话的端点两样都有才算 explicit, 否则走口令认领 (认领写的是全局名单, 一次覆盖所有端点)。 */
const admissionOf = (after: Obj, labels: string[]): Admission => {
  const via = labels.filter((l) => l !== "weixin");
  const globalAllow = strs(at(after, "wrc", "allowFrom")).length > 0;
  const globalCards = strs(at(after, "approval", "approvers")).length > 0 || !!str(at(after, "defaultChat"));
  const uncovered = via.filter((l) => {
    const inst = instanceAfter(after, l);
    return !((globalAllow || strs(inst.allowFrom).length > 0) && (globalCards || strs(inst.approvers).length > 0));
  });
  const mode: Admission["mode"] = uncovered.length === 0 ? "explicit" : "claim";
  const named = uncovered.filter((l) => l.includes("@"));
  const lines = mode === "explicit"
    ? ["每个端点都已有放行名单和审批卡去处, 不需要口令认领; 名单里的人给 bot 发第一条消息即可。"]
    : [
        `首次准入: 在下列任一端点里「私聊」bot 发认领口令, 发的人会成为 defaultChat 并写入全局 allowFrom (对所有端点生效): ${via.join(" / ")}`,
        ...(uncovered.length < via.length ? [`还没有放行名单 / 审批去处的端点: ${uncovered.join(", ")}`] : []),
        ...(named.length ? [`命名账号 (${named.join(", ")}) 不会自动认领; 口令认领可用, 或在该账号下写带前缀的 allowFrom / approvers (不知道 id 就在 bot 的聊天里发 /id)。`] : []),
      ];
  return { mode, via, lines };
};

/** 主入口: 现有文件 + 要接的端点 → 补丁与结局。校验失败 / 同批重复 / 只剩微信 = ok:false, 不产出任何补丁。 */
export const planEndpoints = (existing: ExistingFiles, inputs: readonly EndpointInput[], opts: { overwrite?: boolean } = {}): Plan => {
  const overwrite = opts.overwrite === true;
  const keyOf = (i: EndpointInput): string => i.kind === "feishu" || i.kind === "slack" ? instanceKey(i.kind, i.account || DEFAULT_ACCOUNT) : i.kind;
  const keys = inputs.map(keyOf);
  const dup = keys.filter((k, n) => keys.indexOf(k) !== n);
  if (dup.length) return { ok: false, errors: [`同一端点重复: ${[...new Set(dup)].join(", ")}`] };
  const bad = inputs.flatMap((i) =>
    (i.kind === "wecom" || i.kind === "weixin") && "account" in i && (i as { account?: string }).account
      ? [`${ENDPOINT_LABEL[i.kind]}只有一份全局配置, 不支持命名账号`] : []);
  if (bad.length) return { ok: false, errors: bad };

  const pieces = inputs.map((i) =>
    i.kind === "wecom" ? planWecom(existing, i, overwrite)
    : i.kind === "weixin" ? planWeixin(existing)
    : planInstance(existing, i, overwrite, existing));
  const errors = pieces.flatMap((p) => p.errors);
  if (errors.length) return { ok: false, errors };

  const config = pieces.flatMap((p) => p.patches.config);
  const secrets = pieces.flatMap((p) => p.patches.secrets);
  const labelsAfter = unionOf(configuredLabels(existing), pieces.filter((p) => ["added", "updated", "unchanged"].includes(p.outcome.action)).map((p) => p.outcome.label));
  if (!labelsAfter.some((l) => l !== "weixin")) {
    return { ok: false, errors: ["微信不能单独使用: /wx bind 要在一个已经能说话的端点 (企业微信 / 飞书 / Slack) 里发; 请同时配置至少一个其它端点"] };
  }
  const after = applyPatches(applyPatches(merged(existing), config), secrets);
  return { ok: true, config, secrets, outcomes: pieces.map((p) => p.outcome), admission: admissionOf(after, labelsAfter) };
};

/** 把补丁应用在对象上 (只用于推导「配完之后」的视图, 真正写盘走 config-writer)。 */
const applyPatches = (base: Obj, patches: readonly JsoncPatch[]): Obj =>
  patches.reduce<Obj>((acc, { path, value }) => setIn(acc, path.map(String), value), base);
const setIn = (o: Obj, path: readonly string[], value: unknown): Obj => {
  const [head, ...rest] = path;
  if (head === undefined) return o;
  return { ...o, [head]: rest.length ? setIn(obj(o[head]), rest, value) : value };
};

/** 交互里校验一行名单 (逗号分隔): 返回第一条错误或 undefined。 */
export const listPrefixError = (what: string, kind: NsKind, account: string | undefined, raw: string): string | undefined =>
  prefixErrors(what, parseList(raw), kind, account || DEFAULT_ACCOUNT)[0];

// ── 非交互: `corps init --endpoint feishu --app-id cli_… [--account sales] …` ───────────────
// secret 类只认环境变量 (命令行参数会进 shell 历史 / ps), 名字走 shared/home.ts 的 envOf (CORPS_ 前缀, 旧前缀也读)。
export interface EndpointFlags {
  endpoint?: string; account?: string; "app-id"?: string; domain?: string; "bot-id"?: string;
  "allow-from"?: string; approvers?: string;
}
/** 非交互模式认的环境变量 (不带前缀的名字; 实际读 CORPS_<名>)。 */
export const INIT_ENV = {
  wecomBotId: "WECOM_BOT_ID", wecomSecret: "WECOM_SECRET",
  feishuAppId: "FEISHU_APP_ID", feishuAppSecret: "FEISHU_APP_SECRET",
  slackBotToken: "SLACK_BOT_TOKEN", slackAppToken: "SLACK_APP_TOKEN",
} as const;
/** 禁止走命令行的 secret 类参数 → 该用哪个环境变量。 */
export const SECRET_FLAGS: Readonly<Record<string, string>> = {
  "app-secret": INIT_ENV.feishuAppSecret, secret: INIT_ENV.wecomSecret,
  "bot-token": INIT_ENV.slackBotToken, "app-token": INIT_ENV.slackAppToken,
};

export type FlagsResult = { ok: true; input: EndpointInput } | { ok: false; errors: string[] };

export const endpointFromFlags = (f: EndpointFlags, env: (name: string) => string | undefined): FlagsResult => {
  const kind = f.endpoint;
  const fail = (...errors: string[]): FlagsResult => ({ ok: false, errors });
  if (f.account && (kind === "wecom" || kind === "weixin")) return fail(`${ENDPOINT_LABEL[kind]}只有一份全局配置, 不支持 --account`);
  const need = (name: string): string | undefined => env(name)?.trim() || undefined;
  const lists = { allowFrom: parseList(f["allow-from"]), approvers: parseList(f.approvers) };
  if (kind === "weixin") return { ok: true, input: { kind } };
  if (kind === "wecom") {
    const botId = f["bot-id"] ?? need(INIT_ENV.wecomBotId);
    const secret = need(INIT_ENV.wecomSecret);
    return botId && secret ? { ok: true, input: { kind, botId, secret } }
      : fail(`企业微信需要 botId (--bot-id 或环境变量 CORPS_${INIT_ENV.wecomBotId}) 和 secret (环境变量 CORPS_${INIT_ENV.wecomSecret})`);
  }
  if (kind === "feishu") {
    const appId = f["app-id"] ?? need(INIT_ENV.feishuAppId);
    const appSecret = need(INIT_ENV.feishuAppSecret);
    const domain = f.domain;
    if (domain !== undefined && domain !== "feishu" && domain !== "lark") return fail("--domain 只认 feishu (国内版) 或 lark (国际版)");
    return appId && appSecret
      ? { ok: true, input: { kind, ...(f.account ? { account: f.account } : {}), appId, appSecret, ...(domain ? { domain } : {}), ...lists } }
      : fail(`飞书需要 App ID (--app-id 或环境变量 CORPS_${INIT_ENV.feishuAppId}) 和 App Secret (环境变量 CORPS_${INIT_ENV.feishuAppSecret})`);
  }
  if (kind === "slack") {
    const botToken = need(INIT_ENV.slackBotToken);
    const appToken = need(INIT_ENV.slackAppToken);
    return botToken && appToken
      ? { ok: true, input: { kind, ...(f.account ? { account: f.account } : {}), botToken, appToken, ...lists } }
      : fail(`Slack 需要环境变量 CORPS_${INIT_ENV.slackBotToken} 和 CORPS_${INIT_ENV.slackAppToken}`);
  }
  return fail(`--endpoint 要写 ${ENDPOINT_KINDS.join(" | ")}${kind ? ` (收到 ${kind})` : ""}`);
};
