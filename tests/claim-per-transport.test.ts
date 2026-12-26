// 首次授权暗号 (docs/claim.md): 每个接入层各一条一次性暗号 —— 独立 / 一次性 / 错暗号不放行 / 命名账号前缀 / 非空名单 / 不自动认领。
// 上半是 ClaimGuard + 纯函数, 下半是真 inbound 路由 (fake feishu / slack) 端到端。
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";
import pino from "pino";
import { NS_RE } from "../shared/account-ns.js";
import { instanceHasPeople, newPhrase, phraseMatches } from "../shared/claim-policy.js";
import { ConfigSchema, type Config } from "../shared/config.js";
import { approverDestOf } from "../shared/instance-policy.js";
import type { InboundSink } from "../shared/transport.js";
import { createClaimGuard, type ClaimGuard } from "../daemon/claim.js";
import { installInboundRouter } from "../daemon/inbound.js";
import { createTransportRegistry } from "../daemon/transports.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";
import { createFakeTransport } from "./support/fake-transport.js";

const ROOT = mkdtempSync(join(tmpdir(), "claim-pt-"));
const feishuCred = { appId: "a", appSecret: "s" };
const mkCfg = (over: Record<string, unknown> = {}): Config =>
  ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, daemon: { stateDir: join(ROOT, "state") }, ...over });
const readJson = (p: string): Record<string, any> => parseJsonc(readFileSync(p, "utf8")) as Record<string, any>;
let n = 0;
const fresh = () => {
  const d = join(ROOT, `case${++n}`);
  mkdirSync(d, { recursive: true });
  const source = join(d, "config.jsonc"); writeFileSync(source, "{}\n");
  return { d, source, stateFile: join(d, "claim-state.json"), secretsFile: join(d, "secrets.json") };
};
const who = (over: Record<string, unknown> = {}) => ({ transport: "feishu" as const, isDm: true, sender: "feishu:ou_a", chat: "feishu:user:ou_a", ...over });

// ── 纯函数 ──
assert.ok(phraseMatches("  abc12345  ", "abc12345"), "去首尾空白后精确匹配");
assert.ok(!phraseMatches("abc12345 ", "abc12346"), "差一个字符不放行");
assert.ok(!phraseMatches("abc12345 foo", "abc12345"), "前缀匹配不算");
assert.match(newPhrase(), /^claim-[0-9a-f]{8}(-[0-9a-f]{8}){3}$/);
assert.notEqual(newPhrase(), newPhrase());

// ── 配置校验: 暗号 ≥ 8 字符, 实例键合法, 默认关 ──
assert.throws(() => mkCfg({ claim: { phrases: { feishu: "short" } } }), /至少 8/);
assert.throws(() => mkCfg({ claim: { phrases: { "feishu#Bad Name": "long-enough-phrase" } } }), /实例键/);
assert.throws(() => mkCfg({ claim: { phrases: { "wecom#Bad Name": "long-enough-phrase" } } }), /实例键/, "命名企微账号名同样要合法 (wecom#x 本身自 0.3.0 起合法)");
assert.doesNotThrow(() => mkCfg({ claim: { phrases: { "wecom#x": "long-enough-phrase" } } }), "0.3.0: 企微可有命名账号, 暗号键 wecom#<名>");
assert.throws(() => mkCfg({ claim: { phrases: { telegram: "long-enough-phrase" } } }), /实例键/);
{ const c = mkCfg(); assert.equal(c.claim.allowWhenNonEmpty, false); assert.equal(c.claim.autoFirstDm, false, "自动认领默认关: 不再「谁先来谁拿准入」"); assert.deepEqual(c.claim.phrases, {}); }

// ── instanceHasPeople: 按实例判「首次」──
{
  const c = mkCfg({ wrc: { allowFrom: ["user:boss", "feishu:ou_g"] }, transports: { feishu: feishuCred, accounts: { sales: { kind: "feishu", ...feishuCred, allowFrom: ["feishu@sales:ou_s"] }, ops: { kind: "feishu", ...feishuCred } } } });
  assert.equal(instanceHasPeople(c, "wecom"), true, "全局里有无前缀的人 = 企微已有人");
  assert.equal(instanceHasPeople(c, "feishu"), true, "全局里有 feishu: 前缀的人");
  assert.equal(instanceHasPeople(c, "feishu", "sales"), true, "命名实例自己的名单");
  assert.equal(instanceHasPeople(c, "feishu", "ops"), false, "别的实例的人 (全局 feishu:ou_g / sales 的人) 不算 ops 有人");
  assert.equal(instanceHasPeople(c, "slack"), false);
  assert.equal(instanceHasPeople(mkCfg({ wrc: { allowFrom: ["all"] } }), "slack"), true, "all 对谁都算有人");
  assert.equal(instanceHasPeople(mkCfg({ wrc: { allowFrom: ["feishu:ou_g"] } }), "wecom"), false, "只有飞书的人 → 企微仍是空的");
}

// ── 各 transport 独立暗号 / 一次性 / 错暗号 / 命名账号前缀 ──
{
  const f = fresh();
  const cfg = mkCfg({
    transports: { feishu: feishuCred, slack: { botToken: "xoxb-1", appToken: "xapp-1" }, accounts: { sales: { kind: "feishu", ...feishuCred }, ops: { kind: "slack", botToken: "xoxb-2", appToken: "xapp-2" } } },
    claim: { phrases: { wecom: "wecom-secret-1", feishu: "feishu-secret-1", slack: "slack-secret-1", "feishu#sales": "sales-secret-1", "slack#ops": "ops-secret-1", weixin: "weixin-secret-1" } },
  });
  const g = createClaimGuard(cfg, f);
  assert.deepEqual(g.armedKeys(), ["feishu", "feishu#sales", "slack", "slack#ops", "weixin", "wecom"].sort());

  // 错暗号 / 别的实例的暗号 / 群里 → 不放行
  assert.equal(g.consume("feishu-secret-2", who()), undefined, "错暗号");
  assert.equal(g.consume("wecom-secret-1", who()), undefined, "企微暗号在飞书上无效");
  assert.equal(g.consume("feishu-secret-1", who({ account: "sales" })), undefined, "默认飞书暗号在 feishu@sales 上无效");
  assert.equal(g.consume("sales-secret-1", who()), undefined, "feishu@sales 的暗号在默认飞书上无效");
  assert.equal(g.consume("feishu-secret-1", who({ transport: "slack", sender: "slack:U1", chat: "slack:user:U1" })), undefined, "飞书暗号在 Slack 上无效");
  assert.equal(g.consume("feishu-secret-1", who({ isDm: false, chat: "feishu:chat:oc_1" })), undefined, "群里贴暗号不认 (全群都看得见, principal 还会是整个群)");
  assert.deepEqual(cfg.wrc.allowFrom, [], "以上一概没写任何名单");

  // 默认飞书: 写 transports.feishu.allowFrom (规范 id) + 该实例 defaultChat; 全局 defaultChat 空 → 顺手补
  const h1 = g.consume("  feishu-secret-1 ", who())!;
  assert.ok(h1 && h1.key === "feishu");
  assert.equal(g.consume("feishu-secret-1", who({ sender: "feishu:ou_b" })), undefined, "认领进行中, 第二个人拿不到 (并发)");
  g.commit(h1, f.source);
  assert.deepEqual(cfg.transports.feishu!.allowFrom, ["feishu:ou_a"]);
  assert.equal(cfg.transports.feishu!.defaultChat, "feishu:user:ou_a");
  assert.equal(cfg.defaultChat, "feishu:user:ou_a", "全局 defaultChat 原本空 → 补上");
  assert.deepEqual(cfg.wrc.allowFrom, [], "飞书认领不碰全局 wrc.allowFrom, 企微的门仍关着");
  assert.deepEqual(cfg.transports.slack!.allowFrom ?? [], [], "别的实例不受影响");
  const disk1 = readJson(f.source);
  assert.deepEqual(disk1.transports.feishu.allowFrom, ["feishu:ou_a"]);
  assert.equal(disk1.transports.feishu.defaultChat, "feishu:user:ou_a");
  assert.equal(disk1.defaultChat, "feishu:user:ou_a");
  assert.equal(disk1.wrc, undefined, "磁盘上同样没动 wrc");

  // 一次性: 用过即失效 (同一个人 / 别的人都不行); 该实例已有人, 默认也不再认
  assert.equal(g.consume("feishu-secret-1", who()), undefined);
  assert.equal(g.consume("feishu-secret-1", who({ sender: "feishu:ou_b" })), undefined);
  assert.ok(!g.armedKeys().includes("feishu"));
  assert.ok(g.armedKeys().includes("feishu#sales"), "别的实例的暗号仍有效 (各自独立)");

  // 命名账号: 前缀 feishu@sales:, 写到 accounts.sales 下, 不碰默认实例; defaultChat 全局已有 → 不覆盖
  const h2 = g.consume("sales-secret-1", who({ account: "sales", sender: "feishu@sales:ou_s", chat: "feishu@sales:user:ou_s" }))!;
  g.commit(h2, f.source);
  assert.deepEqual(cfg.transports.accounts.sales!.allowFrom, ["feishu@sales:ou_s"]);
  assert.ok(cfg.transports.accounts.sales!.allowFrom!.every((p) => NS_RE.test(p) && p.startsWith("feishu@sales:")), "不破坏 NS_RE");
  assert.deepEqual(cfg.transports.feishu!.allowFrom, ["feishu:ou_a"], "默认飞书名单没被命名账号的人污染");
  assert.equal(cfg.defaultChat, "feishu:user:ou_a", "全局 defaultChat 已有 → 命名实例认领不覆盖");
  assert.equal(readJson(f.source).transports.accounts.sales.defaultChat, "feishu@sales:user:ou_s");
  assert.equal(approverDestOf(cfg, "feishu", "sales"), "feishu@sales:user:ou_s", "该实例的审批卡先去它自己的 defaultChat");
  assert.equal(approverDestOf(cfg, "slack"), "feishu:user:ou_a", "没认领的实例仍回落全局");

  // 企微: 全局 wrc.allowFrom + 全局 defaultChat (老形状); 单聊 principal = user:x
  const h3 = g.consume("wecom-secret-1", who({ transport: "wecom", sender: "user:zhangsan", chat: "user:zhangsan" }))!;
  g.commit(h3, f.source);
  assert.deepEqual(cfg.wrc.allowFrom, ["user:zhangsan"]);
  assert.equal(cfg.defaultChat, "user:zhangsan", "企微认领 = 老行为, 覆盖全局 defaultChat");

  // 微信: 一对一就是单聊 (isDm=false 也认), 写 chat:wx_ (与 /wx 绑定同写法); 全局 defaultChat 已有 → 不覆盖
  assert.equal(g.consume("weixin-secret-1", who({ transport: "weixin", isDm: false, sender: "chat:wx_abc", chat: "chat:wx_abc" })), undefined,
    "微信与企微共用全局老名单: 企微已有人 → 微信暗号默认不可用 (微信号本就由已授权者经 /wx 绑定)");
  cfg.claim.allowWhenNonEmpty = true;
  const h4 = g.consume("weixin-secret-1", who({ transport: "weixin", isDm: false, sender: "chat:wx_abc", chat: "chat:wx_abc" }))!;
  g.commit(h4, f.source);
  assert.ok(cfg.wrc.allowFrom.includes("chat:wx_abc"));
  assert.equal(cfg.defaultChat, "user:zhangsan");

  // 「重启」: 新 guard 读同一份已用记录 → 用过的暗号不复活 (即便 allowWhenNonEmpty 把名单非空这道闸打开)
  const cfg2 = mkCfg({ transports: { feishu: feishuCred }, claim: { allowWhenNonEmpty: true, phrases: { feishu: "feishu-secret-1" } }, wrc: { allowFrom: ["feishu:ou_a"] } });
  const g2 = createClaimGuard(cfg2, f);
  assert.equal(g2.consume("feishu-secret-1", who({ sender: "feishu:ou_evil" })), undefined, "重启后用过的暗号仍失效");
  cfg2.claim.phrases.feishu = "feishu-secret-NEW";
  assert.ok(g2.consume("feishu-secret-NEW", who({ sender: "feishu:ou_b" })), "换一条新暗号 = 重新武装 (allowWhenNonEmpty 开着)");
}

// ── 非空名单: 默认暗号不可用; 显式开 allowWhenNonEmpty 才可用; 运行时 (corps init) 暗号不受此限 ──
{
  const f = fresh();
  const cfg = mkCfg({ wrc: { allowFrom: ["user:boss"] }, claim: { phrases: { wecom: "wecom-secret-1" } } });
  const g = createClaimGuard(cfg, f);
  assert.equal(g.consume("wecom-secret-1", who({ transport: "wecom", sender: "user:eve", chat: "user:eve" })), undefined, "企微已有人 → 暗号默认失效");
  cfg.claim.allowWhenNonEmpty = true;
  const h = g.consume("wecom-secret-1", who({ transport: "wecom", sender: "user:newbie", chat: "user:newbie" }))!;
  assert.ok(h, "显式开启后非空名单也能凭暗号加人");
  g.commit(h, f.source);
  assert.deepEqual(cfg.wrc.allowFrom, ["user:boss", "user:newbie"]);
  assert.equal(g.consume("wecom-secret-1", who({ transport: "wecom", sender: "user:x", chat: "user:x" })), undefined, "即便开着, 也是一次性");

  // 运行时暗号 (corps init, 限时): 绑实例键, 限时, 一次性; status 不含暗号
  let t = 1_000;
  const g3 = createClaimGuard(mkCfg({ wrc: { allowFrom: ["user:boss"] } }), { ...fresh(), now: () => t });
  g3.arm("wecom", "init-phrase-123", 60);
  assert.equal(g3.status("wecom").armed, true);
  assert.deepEqual(Object.keys(g3.status("wecom")).sort(), ["armed", "claimed", "expired"], "status 不泄露暗号");
  assert.equal(g3.consume("init-phrase-123", who({ transport: "feishu" })), undefined, "企微的运行时暗号在飞书上无效");
  t += 61_000;
  assert.equal(g3.consume("init-phrase-123", who({ transport: "wecom", sender: "user:a", chat: "user:a" })), undefined, "过期失效");
  assert.equal(g3.status("wecom").expired, true);
  g3.arm("wecom", "init-phrase-123", 60);
  const hr = g3.consume("init-phrase-123", who({ transport: "wecom", sender: "user:a", chat: "user:a" }))!;
  assert.equal(hr.source, "runtime");
  assert.equal(g3.status("wecom").claimed?.principal, "user:a");
  assert.equal(g3.consume("init-phrase-123", who({ transport: "wecom", sender: "user:b", chat: "user:b" })), undefined, "一次性");
}

// ── 写盘失败: 不生效 (内存 cfg 不动), release 后暗号仍可再试 ──
{
  const f = fresh();
  const cfg = mkCfg({ claim: { phrases: { wecom: "wecom-secret-1" } } });
  const g = createClaimGuard(cfg, f);
  const h = g.consume("wecom-secret-1", who({ transport: "wecom", sender: "user:a", chat: "user:a" }))!;
  assert.throws(() => g.commit(h, "bad\0path.jsonc"), "配置写不进去 = 抛, 不放人");
  assert.deepEqual(cfg.wrc.allowFrom, [], "没写成 = 内存名单也不放人");
  g.release(h);
  assert.ok(g.consume("wecom-secret-1", who({ transport: "wecom", sender: "user:a", chat: "user:a" })), "release 后可再试");
}

// ── 启动时生成: 只给「名单空 + 没配 + 没用过」的实例; 只写 secrets.json (0600) ──
{
  const f = fresh();
  const cfg = mkCfg({
    wrc: { allowFrom: ["feishu:ou_a"] },
    transports: { feishu: feishuCred, slack: { botToken: "xoxb-1", appToken: "xapp-1" }, accounts: { sales: { kind: "feishu", ...feishuCred } } },
    claim: { phrases: { "feishu#sales": "preset-sales-phrase" } },
  });
  const g = createClaimGuard(cfg, f);
  const made = g.ensurePhrases([{ transport: "wecom" }, { transport: "feishu" }, { transport: "slack" }, { transport: "feishu", account: "sales" }]);
  assert.deepEqual(Object.keys(made).sort(), ["slack", "wecom"], "飞书默认已有人 / sales 已配 → 都不生成");
  assert.equal(cfg.claim.phrases.wecom, made.wecom);
  assert.notEqual(made.wecom, made.slack, "各接入层的暗号互不相同");
  const sec = readJson(f.secretsFile);
  assert.deepEqual(sec.claim.phrases, made, "只写进 secrets.json");
  assert.equal(statSync(f.secretsFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(f.source, "utf8"), "{}\n", "主配置 (可能入库) 一字不动");
  // 再启动一次: 不重复生成 (secrets 里已有 → loadConfig 合并后 cfg.claim.phrases 有值)
  assert.deepEqual(createClaimGuard(cfg, f).ensurePhrases([{ transport: "wecom" }, { transport: "slack" }]), {});
  // 已用过的实例不再生成 (不能每次重启又给空名单的实例开一道门)
  const f2 = fresh();
  const cfgU = mkCfg({ claim: { phrases: { wecom: "wecom-secret-1" } } });
  const gU = createClaimGuard(cfgU, f2);
  gU.commit(gU.consume("wecom-secret-1", who({ transport: "wecom", sender: "user:a", chat: "user:a" }))!, f2.source);
  cfgU.wrc.allowFrom.length = 0; cfgU.claim.phrases = {}; // 模拟: 管理员清空名单 + 删了暗号
  assert.deepEqual(createClaimGuard(cfgU, f2).ensurePhrases([{ transport: "wecom" }]), {}, "用过的实例不自动再生成");
}

// ── 端到端: 真 inbound 路由 + fake feishu / slack ──
{
  const f = fresh();
  const cfg = mkCfg({
    wrc: { mirror: { inboxDir: join(f.d, "inbox") } },
    transports: { feishu: feishuCred, slack: { botToken: "xoxb-1", appToken: "xapp-1" }, accounts: { sales: { kind: "feishu", ...feishuCred } } },
    claim: { phrases: { feishu: "feishu-secret-1", "feishu#sales": "sales-secret-1", slack: "slack-secret-1" } },
  });
  bindWizardStore(loadWizardStore(join(f.d, "wizards.json")));
  const def = createFakeTransport({ id: "feishu" }), sales = createFakeTransport({ id: "feishu", account: "sales" }), slack = createFakeTransport({ id: "slack" });
  const registry = createTransportRegistry();
  for (const r of [def, sales, slack]) registry.register(r.transport);
  const texts = (r: { outbox: Array<{ kind: string; text?: string }> }): string[] => r.outbox.flatMap((o) => (o.kind === "text" ? [o.text!] : []));
  const dispatched: string[] = [];
  const bridge = {
    hasMirrorTarget: () => false, isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }), sessionInfo: () => undefined,
    getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }), newSession: async () => ({ ok: true }), dispatch: async (a: { text: string }) => { dispatched.push(a.text); },
    armCharter: () => undefined, chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }), killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
  };
  const client = { on: () => undefined, replyStream: async () => ({}), downloadFile: async () => { throw new Error("x"); } };
  const claims: ClaimGuard = createClaimGuard(cfg, f);
  const port = installInboundRouter(client as never, cfg, pino({ level: "silent" }), bridge as never, f.source,
    (<T>(write: () => T) => ({ r: write(), note: Promise.resolve("") })) as never,
    { claims, viaSink: true, transports: registry, sourceRoute: () => undefined, guideInbound: async () => ({ ok: true }) } as never);
  const sink: InboundSink = { message: (l) => port.message(l), action: () => undefined, lifecycle: () => undefined };
  await registry.start(sink);
  const settle = () => new Promise((r) => setTimeout(r, 80));
  const dm = (chat: string) => ({ addr: { kind: "direct" as const, chat }, isDm: true });

  // 1. 陌生人单聊第一句 (含「你好」): 不自动认领, 回未授权, 名单仍空
  await def.emitMessage({ ...dm("ou_alice"), text: "你好" });
  await settle();
  assert.ok(texts(def).some((t) => t.includes("未授权")), "陌生人被拒");
  assert.deepEqual(cfg.transports.feishu!.allowFrom ?? [], [], "未授权者没有被自动认领");
  assert.equal(dispatched.length, 0);
  // 2. 错暗号 / 别实例的暗号 / 群里的暗号: 都不放行
  await def.emitMessage({ ...dm("ou_alice"), text: "feishu-secret-2" });
  await def.emitMessage({ ...dm("ou_alice"), text: "slack-secret-1" });
  await def.emitMessage({ addr: { kind: "group", chat: "oc_1" }, isDm: false, text: "feishu-secret-1" });
  await settle();
  assert.deepEqual(cfg.transports.feishu!.allowFrom ?? [], [], "错暗号 / 别的接入层的暗号 / 群里的暗号都不放行");
  // 3. 对的暗号 (默认飞书): 写进 transports.feishu, 回执; 其余实例没动
  await def.emitMessage({ ...dm("ou_alice"), text: "feishu-secret-1" });
  await settle();
  assert.deepEqual(cfg.transports.feishu!.allowFrom, ["feishu:ou_alice"]);
  assert.deepEqual(readJson(f.source).transports.feishu.allowFrom, ["feishu:ou_alice"], "落盘");
  assert.ok(texts(def).some((t) => t.includes("已设为默认会话")), "回执");
  assert.deepEqual(cfg.transports.accounts.sales!.allowFrom ?? [], []); assert.deepEqual(cfg.transports.slack!.allowFrom ?? [], []); assert.deepEqual(cfg.wrc.allowFrom, []);
  // 4. 一次性: 别人再发同一条暗号 → 未授权 (暗号已作废)
  const before = def.outbox.length;
  await def.emitMessage({ ...dm("ou_bob"), sender: { id: "feishu:ou_bob", name: "bob" }, text: "feishu-secret-1" });
  await settle();
  assert.deepEqual(cfg.transports.feishu!.allowFrom, ["feishu:ou_alice"], "暗号用后失效");
  assert.ok(texts(def).slice(before).some((t) => t.includes("未授权")));
  // 5. alice 在飞书上被认了, 不等于在 slack / feishu@sales 上被认
  await slack.emitMessage({ ...dm("U1"), sender: { id: "slack:U1", name: "u" }, text: "hello" });
  await sales.emitMessage({ ...dm("ou_alice"), text: "hello" });
  await settle();
  assert.ok(texts(slack).some((t) => t.includes("未授权")) && texts(sales).some((t) => t.includes("未授权")), "别的实例仍是未授权");
  // 6. 命名账号: 用它自己的暗号, 写带 feishu@sales: 前缀的 id
  await sales.emitMessage({ ...dm("ou_alice"), text: "sales-secret-1" });
  await settle();
  assert.deepEqual(cfg.transports.accounts.sales!.allowFrom, ["feishu@sales:ou_alice"]);
  assert.deepEqual(readJson(f.source).transports.accounts.sales.allowFrom, ["feishu@sales:ou_alice"]);
  assert.deepEqual(cfg.transports.feishu!.allowFrom, ["feishu:ou_alice"], "默认飞书名单不变");
  // 7. 暗号以外的话照常走 (已认领的人说话不再被吞)
  await def.emitMessage({ ...dm("ou_alice"), text: "正常说话" });
  await settle();
  assert.deepEqual(dispatched, ["正常说话"], "已授权者的话照常进会话 (暗号本身没被当 prompt 转发)");
}

console.log("claim-per-transport.test.ts ok");
