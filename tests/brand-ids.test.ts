// 改名 wezard → agentteam 的线上标识: 写新、读两种 (shared/brand-ids.ts)。
// 覆盖四项: ① MCP server 名 (工具全名) ② reminder 属性 ③ 账本系统作者 ④ tmux pane 标记。
// 旧名这一半必须永远有测试 —— 旧 transcript / 旧账本行 / 升级前的 pane 不会被改写。
// 运行: npx tsx tests/brand-ids.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEGACY_PANE_MARK, MCP_SERVER, PANE_MARK, PANE_MARK_FORMAT, SYSTEM_AUTHOR, canonicalToolName, isOurMcpTool, isSystemAuthor, kindOf, stripMcpPrefix,
} from "../shared/brand-ids.js";
import { evaluateAllow } from "../shared/allow-rules.js";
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

// ── ① MCP server 名: 新旧两种前缀都认 ────────────────────────────────
{
  assert.equal(MCP_SERVER, "agentteam");
  for (const n of ["mcp__agentteam__chat_reply", "mcp__wezard__chat_reply", "mcp_agentteam.chat_reply", "mcp_wezard.chat_reply"]) {
    assert.equal(isOurMcpTool(n), true, n);
  }
  for (const n of ["mcp__agentteam2__x", "mcp__wezard2__x", "mcp_wezard_extra.y", "mcp__lisct__add", "Bash"]) assert.equal(isOurMcpTool(n), false, n);
  assert.equal(stripMcpPrefix("mcp__wezard__delegate"), "delegate");
  assert.equal(stripMcpPrefix("mcp__agentteam__delegate"), "delegate");
  // 四种拼写 (Claude / CodeBuddy REPL 两种, 新旧 server) 都归一成新名全名
  for (const p of ["mcp__wezard__x", "mcp_wezard.x", "mcp.wezard.x", "mcp__agentteam__x", "mcp_agentteam.x", "mcp.agentteam.x"]) {
    assert.equal(canonicalToolName(p), "mcp__agentteam__x", p);
  }
  assert.equal(canonicalToolName("mcp__other__x"), undefined);

  // 审批内置豁免: 旧 pane 的 mcp__wezard__* 与新 pane 的 mcp__agentteam__* 一样不发卡
  for (const n of ["mcp__agentteam__notify", "mcp__wezard__notify", "mcp_agentteam.notify", "mcp_wezard.notify"]) {
    assert.equal(evaluateAllow([], n, {}).allowed, true, n);
  }
  assert.equal(evaluateAllow([], "mcp__agentteam2__notify", {}).allowed, false, "只豁免这两个 server");

  // REPL 脚本下钻 (guide / monitor 的拒绝表): 新旧命名空间同一张白名单
  const refuse = (what: string): string => "refused:" + what;
  const tools = new Set(["chat_reply"]);
  for (const ns of ["mcp.agentteam", "mcp.wezard", "mcp_agentteam", "mcp_wezard"]) {
    assert.equal(execToolRefusal(`await ${ns}.chat_reply({text:"x"})`, tools, refuse), "", ns + " 放行白名单内的");
    assert.match(execToolRefusal(`await ${ns}.delegate({})`, tools, refuse), /refused/, ns + " 白名单外照拒");
  }

  // transcript 读侧: REPL 里的调用拼写不论新旧都归一成新名全名
  for (const src of ['await mcp.wezard.chat_say({text:"a"})', 'await mcp.agentteam.chat_say({text:"a"})', 'await tools.mcp__wezard__chat_say({text:"a"})']) {
    assert.deepEqual(callsInExec(src).map((c) => c.toolName), ["mcp__agentteam__chat_say"], src);
  }

  // 管家手刹: 自家 MCP 的读 / 派活放行 (名字含新名或旧名)
  const guard = makeStewardGuard();
  for (const n of ["mcp__agentteam__delegate", "mcp__wezard__delegate"]) {
    assert.equal(guard({ sessionId: "s", turn: "t", toolName: n, toolInput: {}, budget: 1 }), undefined, n);
  }

  // set_model scope:default 的自改配置守卫、codex 自调用豁免: 两种名字
  for (const n of ["mcp__agentteam__set_model", "mcp__wezard__set_model"]) {
    assert.ok(selfConfigWriteOf(n, { scope: "default" }), n);
    assert.equal(codexSelfCallBypass({ tool_name: n, tool_input: { scope: "default" } } as never), undefined, n + " default 作用域不豁免");
    assert.ok(codexSelfCallBypass({ tool_name: n, tool_input: { scope: "session" } } as never), n);
  }
  assert.ok(codexSelfCallBypass({ tool_name: "mcp__wezard__notify", tool_input: {} } as never));
  assert.ok(codexSelfCallBypass({ tool_name: "mcp__agentteam__notify", tool_input: {} } as never));

  // 新 pane 的 --mcp-config 注册的是新名
  const dir = mkdtempSync(join(tmpdir(), "brand-ids-"));
  try {
    const { file } = prepareSessionMcp(dir, { socketPath: join(dir, "d.sock"), transport: "relay" });
    const servers = Object.keys(JSON.parse(readFileSync(file, "utf8")).mcpServers);
    assert.deepEqual(servers, ["agentteam"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ── ② reminder 属性: 写新, 读新旧 ────────────────────────────────────
{
  const written = renderReminder({ agentteam: "hint" }, ["正文"]);
  assert.match(written, /<system-reminder agentteam="hint">/);
  assert.doesNotMatch(written, /wezard=/);
  assert.match(charterPreamble("我是谁"), /<system-reminder agentteam="charter">/);

  const oldEnv = 'hi\n<system-reminder wezard="envelope" kind="task" from="t1" scope="private">x</system-reminder>';
  const newEnv = 'hi\n<system-reminder agentteam="envelope" kind="task" from="t1" scope="private">x</system-reminder>';
  for (const t of [oldEnv, newEnv]) {
    assert.equal(parseReminders(t)[0]!.attrs.agentteam, "envelope", "解析把旧属性归一成新名");
    assert.equal(parseEnvelope(t)?.kind, "task");
    assert.equal(parseEnvelope(t)?.from, "定时 t1");
    assert.equal(stripReminders(t), "hi");
  }
  assert.equal(kindOf({ wezard: "hint" }), "hint");
  assert.equal(kindOf({ agentteam: "lead", wezard: "hint" }), "lead", "两个都在新的赢");

  // 注入事件 id 回写 / 提交见证: 旧信封也认, 回写后落成新名
  const stamped = withMsg(oldEnv, "m1");
  assert.equal(carriesMsg(stamped, "m1"), true);
  assert.match(stamped, /agentteam="envelope"/);
  assert.equal(carriesMsg('x\n<system-reminder wezard="message-event" event="m2"></system-reminder>', "m2"), true, "旧 message-event");
  assert.equal(carriesMsg(withMsg("x", "m3"), "m3"), true, "新 message-event");

  // 老账本行尾巴: 新旧属性的块都能剥
  const tail = (a: string): string => `原话\n<system-reminder ${a}="hint">h</system-reminder>\n<system-reminder ${a}="roster">r</system-reminder>`;
  assert.equal(stripLegacyTail(tail("wezard")), "原话");
  assert.equal(stripLegacyTail(tail("agentteam")), "原话");
}

// ── ③ 账本系统作者: 写新, 读新旧 ─────────────────────────────────────
{
  assert.equal(SYSTEM_AUTHOR, "agentteam");
  assert.equal(DAEMON.id, "agentteam");
  assert.equal(DAEMON.kind, "daemon");
  assert.equal(isSystemAuthor("agentteam"), true);
  assert.equal(isSystemAuthor("wezard"), true, "旧账本 / 旧 transcript 里的系统作者");
  assert.equal(isSystemAuthor(".alice"), false);
  assert.equal(isSystemAuthor("张三"), false);

  // 渲染: daemon 作者不论 id 是新是旧, 都按 nameOf 的系统名画
  const names = { nameOf: (w: { kind: string }) => (w.kind === "daemon" ? SYSTEM_AUTHOR : "x"), roomLabel: () => "r" };
  const row = { op: "msg", id: "r1.1", seq: 1, kind: "system", author: { kind: "daemon", id: "wezard" }, text: "旧行" } as unknown as MsgRow;
  assert.match(renderMsgLine(row, names as never, "a1b2c3d4"), /agentteam/);

  // 重载后认回这一轮是谁开的口: 系统行 (新旧作者) 不是人话; 人话行才是
  const wake = (author: string): string => `【群G】#a1b2c3d4 群\n[abcd1234.1] ${author}: 内容`;
  assert.equal(humanOpening(wake("wezard")), undefined, "旧系统作者不是人");
  assert.equal(humanOpening(wake("agentteam")), undefined, "新系统作者不是人");
  assert.equal(humanOpening(wake("张三"))?.speaker, "张三");
  assert.equal(parseInjection(wake("wezard"))![0]!.lines[0]!.author, "wezard", "读侧不改写旧行");
}

// ── ④ pane 标记: 写两个, 读任一 ──────────────────────────────────────
{
  assert.equal(PANE_MARK, "@agentteam_managed");
  assert.equal(LEGACY_PANE_MARK, "@wezard_managed");
  assert.ok(PANE_FORMAT.includes(PANE_MARK_FORMAT), "僵尸回收读两个标记");
  // 一个字段、值 "1" = managed (字段数不变, 旧测试 / 解析器照旧)
  const row = (managed: string): string => ["%1", "100", "bash", managed, "main", "w", "1", "1700000000", "0", "0", "0", "/tmp"].join("\t");
  assert.equal(parsePaneRows(row("1"))[0]?.managed, true);
  assert.equal(parsePaneRows(row(""))[0]?.managed, false);

  // 真 tmux (有就测, 隔离 socket): 格式串对「只有旧 / 只有新 / 都没有」三种 pane 的取值
  if (spawnSync("tmux", ["-V"]).status === 0) {
    const L = `bt-${process.pid}`;
    const tmux = (...a: string[]) => spawnSync("tmux", ["-L", L, ...a], { encoding: "utf8" });
    try {
      assert.equal(tmux("-f", "/dev/null", "new-session", "-d", "-s", "t", "sleep 30").status, 0);
      const pane = tmux("list-panes", "-a", "-F", "#{pane_id}").stdout.trim().split("\n")[0]!;
      const seen = (): string => tmux("display-message", "-p", "-t", pane, PANE_MARK_FORMAT).stdout.trim();
      assert.equal(seen(), "", "没有标记");
      tmux("set-option", "-p", "-t", pane, LEGACY_PANE_MARK, "1");
      assert.equal(seen(), "1", "只有旧标记 (升级前的 pane)");
      tmux("set-option", "-pu", "-t", pane, LEGACY_PANE_MARK);
      tmux("set-option", "-p", "-t", pane, PANE_MARK, "1");
      assert.equal(seen(), "1", "只有新标记");
    } finally { tmux("kill-server"); }
  }
}

console.log("brand-ids.test: ok");
