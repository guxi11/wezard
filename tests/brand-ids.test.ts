// 品牌线上标识 wezard → agentteam → corps: 写现行名 (corps)、读三代 (shared/brand-ids.ts)。
// 覆盖: ① MCP server 名 (工具全名) ② reminder 属性 ③ 账本系统作者 / 正文头 ④ tmux pane 标记 ⑤ 请求头 / 技能命名空间。
// 旧两代名这一半必须永远有测试 —— 旧 transcript / 旧账本行 / 升级前的 pane 不会被改写。
// 运行: npx tsx tests/brand-ids.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRANDS, BRAND_ALT, BUILTIN_BOT_NAMES, MCP_ALLOW_RULES, MCP_SERVER, canonServer, header, headerFrom, headerNames, skillIsOurs, systemHeadRe, SYSTEM_HEAD, isOurToolRef, PANE_MARK, PANE_MARKS, PANE_MARK_FORMAT, SYSTEM_AUTHOR, canonicalToolName, isOurMcpTool, isSystemAuthor, kindOf, stripMcpPrefix,
} from "../shared/brand-ids.js";
import { evaluateAllow, ruleMatchesAny } from "../shared/allow-rules.js";
import { callsInExec } from "../shared/tool-hints.js";
import { execToolRefusal } from "../daemon/exec-surface.js";
import { makeStewardGuard } from "../daemon/steward-guard.js";
import { selfConfigWriteOf } from "../daemon/danger.js";
import { codexSelfCallBypass } from "../shared/codex-approval.js";
import { prepareSessionMcp } from "../shared/session-mcp.js";
import { carriesMsg, parseEnvelope, parseReminders, renderReminder, stripLegacyTail, stripReminders, withMsg } from "../shared/reminder.js";
import { charterPreamble } from "../shared/charter-rearm.js";
import { DAEMON, renderMsgLine, type MsgRow } from "../shared/room.js";
import { humanOpening, parseInjection } from "../shared/inject-view.js";
import { parsePaneRows, PANE_FORMAT } from "../daemon/zombie-panes.js";

// 三代名字 (字面量故意写在测试里: 这里就是要钉住线上标识)。
const GENS = ["corps", "agentteam", "wezard"] as const;
const OLD = ["agentteam", "wezard"] as const;

// ── ① MCP server 名: 三代前缀都认, 写现行名 ───────────────────────────
{
  assert.equal(MCP_SERVER, "corps");
  assert.deepEqual([...BRANDS], [...GENS]);
  assert.equal(BRAND_ALT, "corps|agentteam|wezard");
  for (const g of GENS) {
    for (const n of [`mcp__${g}__chat_reply`, `mcp_${g}.chat_reply`]) assert.equal(isOurMcpTool(n), true, n);
    assert.equal(isOurMcpTool(`mcp__${g}2__x`), false, `${g}2`);
    assert.equal(stripMcpPrefix(`mcp__${g}__delegate`), "delegate");
    // 三种拼写 (Claude / CodeBuddy REPL 两种) 都归一成现行名全名
    for (const p of [`mcp__${g}__x`, `mcp_${g}.x`, `mcp.${g}.x`]) assert.equal(canonicalToolName(p), "mcp__corps__x", p);
    // 审批内置豁免: 旧 pane 的工具与新 pane 的一样不发卡
    for (const n of [`mcp__${g}__notify`, `mcp_${g}.notify`]) assert.equal(evaluateAllow([], n, {}).allowed, true, n);
    assert.equal(evaluateAllow([], `mcp__${g}2__notify`, {}).allowed, false, "只豁免我们的 server");
  }
  for (const n of ["mcp_wezard_extra.y", "mcp__lisct__add", "Bash"]) assert.equal(isOurMcpTool(n), false, n);
  assert.equal(canonicalToolName("mcp__other__x"), undefined);
  assert.deepEqual([...MCP_ALLOW_RULES], ["mcp__corps", "mcp__agentteam", "mcp__wezard"]);

  // REPL 脚本下钻 (guide / monitor 的拒绝表): 各代命名空间同一张白名单
  const refuse = (what: string): string => "refused:" + what;
  const tools = new Set(["chat_reply"]);
  for (const g of GENS) for (const ns of [`mcp.${g}`, `mcp_${g}`]) {
    assert.equal(execToolRefusal(`await ${ns}.chat_reply({text:"x"})`, tools, refuse), "", ns + " 放行白名单内的");
    assert.match(execToolRefusal(`await ${ns}.delegate({})`, tools, refuse), /refused/, ns + " 白名单外照拒");
  }

  // transcript 读侧: REPL 里的调用拼写不论哪代都归一成现行名全名
  for (const g of GENS) for (const src of [`await mcp.${g}.chat_say({text:"a"})`, `await tools.mcp__${g}__chat_say({text:"a"})`]) {
    assert.deepEqual(callsInExec(src).map((c) => c.toolName), ["mcp__corps__chat_say"], src);
  }

  // 领主手刹、set_model scope:default 守卫、codex 自调用豁免: 各代名字
  const guard = makeStewardGuard();
  for (const g of GENS) {
    const n = `mcp__${g}__delegate`;
    assert.equal(guard({ sessionId: "s", turn: "t", toolName: n, toolInput: {}, budget: 1 }), undefined, n);
    const sm = `mcp__${g}__set_model`;
    assert.ok(selfConfigWriteOf(sm, { scope: "default" }), sm);
    assert.equal(codexSelfCallBypass({ tool_name: sm, tool_input: { scope: "default" } } as never), undefined, sm + " default 作用域不豁免");
    assert.ok(codexSelfCallBypass({ tool_name: sm, tool_input: { scope: "session" } } as never), sm);
    assert.ok(codexSelfCallBypass({ tool_name: `mcp__${g}__notify`, tool_input: {} } as never), g);
  }

  // 新 pane 的 --mcp-config 注册的是现行名
  const dir = mkdtempSync(join(tmpdir(), "brand-ids-"));
  try {
    const { file } = prepareSessionMcp(dir, { socketPath: join(dir, "d.sock"), transport: "relay" });
    const cfg = JSON.parse(readFileSync(file, "utf8")).mcpServers;
    assert.deepEqual(Object.keys(cfg), ["corps"]);
    assert.deepEqual(Object.keys(cfg.corps.env), ["CORPS_DAEMON_SOCK"], "env 只写现行前缀");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ── ② reminder 属性: 写现行名, 读三代 ─────────────────────────────────
{
  const written = renderReminder({ corps: "hint" }, ["正文"]);
  assert.match(written, /<system-reminder corps="hint">/);
  assert.doesNotMatch(written, /wezard=|agentteam=/);
  assert.match(charterPreamble("我是谁"), /<system-reminder corps="charter">/);

  const env = (a: string): string => `hi\n<system-reminder ${a}="envelope" kind="task" from="t1" scope="private">x</system-reminder>`;
  for (const g of GENS) {
    const t = env(g);
    assert.equal(parseReminders(t)[0]!.attrs.corps, "envelope", `${g}: 解析把旧属性归一成现行名`);
    assert.equal(parseEnvelope(t)?.kind, "task");
    assert.equal(parseEnvelope(t)?.from, "定时 t1");
    assert.equal(stripReminders(t), "hi");
    assert.equal(kindOf({ [g]: "hint" }), "hint");
  }
  assert.equal(kindOf({ corps: "lead", wezard: "hint" }), "lead", "几代都在现行的赢");
  assert.equal(kindOf({ agentteam: "lead", wezard: "hint" }), "lead", "旧两代都在较新的赢");
  assert.equal(kindOf({ x: "1" }), "");

  // 注入事件 id 回写 / 提交见证: 旧信封也认, 回写后落成现行名
  for (const g of OLD) {
    const stamped = withMsg(env(g), "m1");
    assert.equal(carriesMsg(stamped, "m1"), true, g);
    assert.match(stamped, /corps="envelope"/);
    assert.equal(carriesMsg(`x\n<system-reminder ${g}="message-event" event="m2"></system-reminder>`, "m2"), true, `${g} message-event`);
  }
  assert.equal(carriesMsg(withMsg("x", "m3"), "m3"), true, "新 message-event");

  // 老账本行尾巴: 三代属性的块都能剥
  for (const g of GENS) {
    const tail = `原话\n<system-reminder ${g}="hint">h</system-reminder>\n<system-reminder ${g}="roster">r</system-reminder>`;
    assert.equal(stripLegacyTail(tail), "原话", g);
  }
}

// ── ③ 账本系统作者 / 正文头: 写现行名, 读三代 ──────────────────────────
{
  assert.equal(SYSTEM_AUTHOR, "corps");
  assert.equal(DAEMON.id, "corps");
  assert.equal(DAEMON.kind, "daemon");
  for (const g of GENS) assert.equal(isSystemAuthor(g), true, `${g}: 旧账本 / 旧 transcript 里的系统作者`);
  assert.equal(isSystemAuthor(".alice"), false);
  assert.equal(isSystemAuthor("张三"), false);
  assert.deepEqual([...BUILTIN_BOT_NAMES], [...GENS]);
  assert.equal(SYSTEM_HEAD, "[corps] ");
  for (const g of GENS) assert.equal(systemHeadRe("mirror").test(`[${g}] x`), true, g);
  assert.equal(systemHeadRe("mirror").test("[mirror] x"), true);
  assert.equal(systemHeadRe().test("[mirror] x"), false);

  // 渲染: daemon 作者不论 id 是哪代, 都按 nameOf 的系统名画
  const names = { nameOf: (w: { kind: string }) => (w.kind === "daemon" ? SYSTEM_AUTHOR : "x"), roomLabel: () => "r" };
  for (const g of OLD) {
    const row = { op: "msg", id: "r1.1", seq: 1, kind: "system", author: { kind: "daemon", id: g }, text: "旧行" } as unknown as MsgRow;
    assert.match(renderMsgLine(row, names as never, "a1b2c3d4"), /corps/);
  }

  // 重载后认回这一轮是谁开的口: 系统行 (各代作者) 不是人话; 人话行才是
  const wake = (author: string): string => `【群G】#a1b2c3d4 群\n[abcd1234.1] ${author}: 内容`;
  for (const g of GENS) assert.equal(humanOpening(wake(g)), undefined, `${g} 系统作者不是人`);
  assert.equal(humanOpening(wake("张三"))?.speaker, "张三");
  assert.equal(parseInjection(wake("wezard"))![0]!.lines[0]!.author, "wezard", "读侧不改写旧行");
}

// ── ④ pane 标记: 写现行, 读三代 ───────────────────────────────────────
{
  assert.equal(PANE_MARK, "@corps_managed");
  assert.deepEqual([...PANE_MARKS], ["@corps_managed", "@agentteam_managed", "@wezard_managed"]);
  assert.equal(PANE_MARK_FORMAT, "#{?#{@corps_managed},#{@corps_managed},#{?#{@agentteam_managed},#{@agentteam_managed},#{@wezard_managed}}}");
  assert.ok(PANE_FORMAT.includes(PANE_MARK_FORMAT), "僵尸回收读三个标记");
  // 一个字段、值 "1" = managed (字段数不变, 旧测试 / 解析器照旧)
  const row = (managed: string): string => ["%1", "100", "bash", managed, "main", "w", "1", "1700000000", "0", "0", "0", "/tmp"].join("\t");
  assert.equal(parsePaneRows(row("1"))[0]?.managed, true);
  assert.equal(parsePaneRows(row(""))[0]?.managed, false);

  // 真 tmux (有就测, 隔离 socket): 格式串对「没有 / 只有某一代」的取值
  if (spawnSync("tmux", ["-V"]).status === 0) {
    const L = `bt-${process.pid}`;
    const tmux = (...a: string[]) => spawnSync("tmux", ["-L", L, ...a], { encoding: "utf8" });
    try {
      assert.equal(tmux("-f", "/dev/null", "new-session", "-d", "-s", "t", "sleep 30").status, 0);
      const pane = tmux("list-panes", "-a", "-F", "#{pane_id}").stdout.trim().split("\n")[0]!;
      const seen = (): string => tmux("display-message", "-p", "-t", pane, PANE_MARK_FORMAT).stdout.trim();
      assert.equal(seen(), "", "没有标记");
      for (const m of ["@wezard_managed", "@agentteam_managed", "@corps_managed"]) {
        tmux("set-option", "-p", "-t", pane, m, "1");
        assert.equal(seen(), "1", `只有 ${m}`);
        tmux("set-option", "-pu", "-t", pane, m);
        assert.equal(seen(), "", `清掉 ${m} 后回到没有`);
      }
    } finally { tmux("kill-server"); }
  }
}

// ── ⑤ 请求头 / 技能命名空间 ───────────────────────────────────────────
{
  assert.equal(header("token"), "x-corps-token");
  assert.deepEqual(headerNames("pane"), ["x-corps-pane", "x-agentteam-pane", "x-wezard-pane"]);
  const get = (h: Record<string, string>) => (n: string): string | undefined => h[n];
  assert.equal(headerFrom(get({ "x-corps-token": "n", "x-wezard-token": "o" }), "token"), "n", "现行优先");
  assert.equal(headerFrom(get({ "x-wezard-relay": "1" }), "relay"), "1", "升级前的 relay 进程只发旧头");
  assert.equal(headerFrom(get({ "x-agentteam-session": "s" }), "session"), "s");
  assert.equal(headerFrom(get({ "x-corps-token": "", "x-agentteam-token": "o" }), "token"), "o", "空串视为未设");
  assert.equal(headerFrom(get({}), "token"), undefined);
  for (const g of GENS) assert.equal(skillIsOurs(`${g}:audit`), true, g);
  assert.equal(skillIsOurs("corpsx:audit"), false);
  assert.equal(skillIsOurs("lisct"), false);
}

// ── 返修: server 名精确匹配 / 规则 server 名归一 ─────────────────────
{
  // 精确匹配: 子串含 server 名的别人的 server 不算我们的
  for (const n of ["mcp__foocorps__rm", "mcp__corpsx__rm", "mcp__fooagentteam__rm", "mcp__plugin_wezard_wezard__x", "mcp_foocorps.rm", "mcp.foocorps.rm", "tools.mcp__foocorps__rm", "Bash"]) {
    assert.equal(isOurMcpTool(n), false, n);
    assert.equal(isOurToolRef(n), false, n);
  }
  for (const g of GENS) for (const n of [`mcp__${g}__x`, `mcp.${g}.x`, `mcp_${g}.x`, `tools.mcp__${g}__x`]) assert.equal(isOurToolRef(n), true, n);
  assert.equal(evaluateAllow([], "mcp__foocorps__rm", {}).allowed, false, "别人的 server 不自动放行");
  assert.equal(selfConfigWriteOf("mcp__foocorps__set_model", { scope: "default" }), undefined);
  assert.equal(selfConfigWriteOf("mcp__x__wezard__set_model", { scope: "default" }), undefined);

  // 领主手刹: 自家 server 的调用免配额; 子串含名字的别人的 server 吃配额
  const quota = (name: string): boolean => {
    const g = makeStewardGuard();
    return [0, 1].map(() => g({ sessionId: "s", turn: "t", toolName: name, toolInput: {}, budget: 1 })).some((r) => r !== undefined);
  };
  for (const g of GENS) assert.equal(quota(`mcp__${g}__delegate`), false, g);
  assert.equal(quota("mcp__foocorps__delegate"), true, "别人的 server 不免配额");
  const replQuota = (code: string): boolean => {
    const g = makeStewardGuard();
    return [0, 1].map(() => g({ sessionId: "s", turn: "t", toolName: "REPL", toolInput: { code }, budget: 1 })).some((r) => r !== undefined);
  };
  assert.equal(replQuota("await mcp.corps.delegate({})"), false, "REPL 下钻: 现行命名空间");
  assert.equal(replQuota("await mcp.agentteam.delegate({})"), false, "REPL 下钻: 上一代");
  assert.equal(replQuota("await mcp_wezard.delegate({})"), false, "REPL 下钻: 最老一代");
  assert.equal(replQuota("await mcp.foocorps.delegate({})"), true, "REPL 下钻: 别人的 server 吃配额");

  // 规则 server 名归一: 旧规则匹配新 pane 的工具, 新规则匹配旧 pane 的工具 (deny / ask 不能悄悄失效)
  for (const g of OLD) {
    assert.equal(canonServer(`mcp__${g}`), "mcp__corps");
    assert.equal(canonServer(`mcp__${g}__x`), "mcp__corps__x");
    assert.equal(canonServer(`mcp__${g}2__x`), `mcp__${g}2__x`);
    assert.equal(ruleMatchesAny([`mcp__${g}__delegate`], "mcp__corps__delegate", {}), `mcp__${g}__delegate`, `${g} 工具规则 → 新工具名`);
    assert.equal(ruleMatchesAny(["mcp__corps__delegate"], `mcp__${g}__delegate`, {}), "mcp__corps__delegate", `新工具规则 → ${g} 工具名`);
    assert.equal(ruleMatchesAny([`mcp__${g}`], "mcp__corps__notify", {}), `mcp__${g}`, `${g} server 级规则 → 新工具名`);
    assert.equal(ruleMatchesAny(["mcp__corps"], `mcp__${g}__notify`, {}), "mcp__corps", `新 server 级规则 → ${g} 工具名`);
    assert.equal(ruleMatchesAny([`mcp__${g}__delegate`], "REPL", { code: "await mcp_corps.delegate({})" }), `mcp__${g}__delegate`, `REPL 内层 (新) ← ${g} 规则`);
    assert.equal(ruleMatchesAny(["mcp__corps__delegate"], "REPL", { code: `await mcp_${g}.delegate({})` }), "mcp__corps__delegate", `REPL 内层 (${g}) ← 新规则`);
  }
  assert.equal(canonServer("mcp__foocorps__x"), "mcp__foocorps__x");
  assert.equal(ruleMatchesAny(["mcp__wezard__delegate"], "mcp__corps__notify", {}), undefined, "只归一 server 段, 工具名仍要相同");
  assert.equal(ruleMatchesAny(["mcp__wezard"], "mcp__foocorps__rm", {}), undefined, "别人的 server 不被我们的规则覆盖");
}

console.log("brand-ids.test: ok");
