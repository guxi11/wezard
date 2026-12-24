import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { installInboundRouter } from "../daemon/inbound.js";
import { renderSyncReport } from "../daemon/cfg-sync.js";
import { renderAccounts } from "../daemon/weixin-cmd.js";

// Run the production reply closures with controlled transports, avoiding tmux
// or live sessions.
const mirror = readFileSync("daemon/mirror-bridge.ts", "utf8");
const inbound = readFileSync("daemon/inbound.ts", "utf8");
const transpile = (source: string): string => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const closure = (source: string, begin: string, end: string): string => {
  const start = source.indexOf(begin);
  const stop = source.indexOf(end, start);
  assert(start >= 0 && stop > start, `missing production closure ${begin}`);
  return source.slice(start, stop);
};
const newReply = closure(mirror, "  const pushProjectInfo =", "  // Cwd is CHAT-SCOPED");
const clearReply = closure(mirror,
  "        if (armMigration) {",
  "        // Don't await the stream's lifetime");
{
  const sent: string[] = [];
  const attached = {};
  const cfg = { wrc: { mirror: {} } };
  // P7-S2: pushProjectInfo 里多了严格群出站门 (strictBase(baseOfKey(target))) —— 抽出来的
  // 闭包不再自含, 这两个 helper 由测试注入 (与 stripPrincipalPrefix 同一待遇)。
  // 无附着时 pushProjectInfo 经 sendMd (传输入口, cut-bridge) 发出: 这里注入一个记录用的 sendMd + 同口径的 roomOfPrincipal。
  const push = new Function("cfg", "byTarget", "sendStandalone", "stripPrincipalPrefix", "sendMd", "roomOfPrincipal", "withTagHeader", "log", "baseOfKey", "strictBase",
    transpile(`${newReply}\nreturn pushProjectInfo;`))(
      cfg, new Map([["user:tester", attached]]), (_a: unknown, text: string) => sent.push(text),
      (key: string) => key.replace(/^user:/, ""),
      async (_room: string, md: string) => { sent.push(md); return { ok: true }; },
      (key: string) => key.split("#")[0]!,
      (_key: string, text: string) => text, pino({ level: "silent" }),
      (key: string) => key.split("#")[0]!, () => false,
    );
  push("user:tester", "created");
  push("user:missing", "created");
  push("user:tester");
  assert.deepEqual(sent, ["created", "created"], "/new sends one result and no tip-only message");
  let watched = 0;
  const a: any = {};
  // strictChat 由测试注入: /clear 的确认在严格群带 [agentteam] 前缀 (见 strict-new-ack.test)。
  new Function("cfg", "armMigration", "sendStandalone", "a", "preClearBaseline", "startMigrationWatcher", "jsonlIsPostClearChild", "strictChat",
    transpile(clearReply))(cfg, true, (_a: unknown, text: string) => sent.push(text), a, "baseline", () => watched++, () => true, () => false);
  assert.equal(sent.at(-1), "cleared");
  assert.deepEqual(a.clearRebind, { baseline: "baseline" });
  assert.equal(watched, 1, "/clear still arms its migration watcher");
}

const handlers = new Map<string, (...args: any[]) => Promise<void>>();
const replies: string[] = [];
const spawned: any[][] = [];
const cfg = ConfigSchema.parse({ bot: { botId: "test", secret: "test" }, wrc: { allowFrom: ["user:tester"] } });
const client = {
  on: (event: string, handler: any) => handlers.set(event, handler),
  replyStream: async (_frame: unknown, _id: string, text: string) => replies.push(text),
};
let sessionInfoStub: any = { cli: "claude", model: "opus", effort: "high", jsonlPath: "" };
const bridge = {
  hasMirrorTarget: () => true,
  status: () => ({ mirrors: [] }),
  getCwd: () => ({ runningCwd: "/repo/current", pendingCwd: "/repo/next", defaultCwd: "/repo/default" }),
  newSession: async (...args: any[]) => { spawned.push(args); return { ok: false, reason: "spawn denied" }; },
  chatRoster: () => [{ base: "user:tester", name: "team", self: true, targets: ["user:tester#worker"] }],
  sessionInfo: (who: string) => (who === "user:tester" ? sessionInfoStub : undefined),
  peers: async () => [{ target: "user:tester#worker", cwd: "/repo/current", cli: "codex", label: "🧙", paneAlive: true, busy: false, self: true, summary: "done" }],
};
installInboundRouter(client as any, cfg, pino({ level: "silent" }), bridge as any,
  "/private/tmp/unused-slash-reply-test.jsonc", (() => {}) as any);
const run = async (command: string): Promise<string> => {
  const before = replies.length;
  await handlers.get("message.text")!({ headers: { req_id: command }, body: {
    msgid: command, chattype: "single", from: { userid: "tester" }, msgtype: "text", text: { content: command },
  } });
  assert.equal(replies.length, before + 1, `${command} has one result`);
  return replies.at(-1)!;
};
// /pwd 现在只回 runningCwd 一行 (老版带「📂 当前项目」多行回执)。
assert.equal(await run("/pwd"), "/repo/current");
// newSession(who, name, {silent, model}): CLI 后端由全局 defaultCli 决定, 不再是位置参数;
// 认不出的 token (如旧写法的 "codex") 一律当正文, 模型槽只吃别名/slug。
assert.equal(await run("/new gpt-6.1-sol"), "[agentteam] /new failed: spawn denied");
assert.equal(spawned[0]![2].model, "gpt-6.1-sol");
assert.equal(spawned[0]![2].silent, false);
// /name、/chats 已下线 (756ac5b / 101712f): 不再是命令, 按普通文本转发, 命名走 wizard_identity。
for (const command of ["/peers"]) {
  const text = await run(command);
  assert.match(text, /worker|done|会话/);
  assert.doesNotMatch(text, />|协作：|分身：|起名：|寻址：|💡/);
}
assert.match(await run("/help"), /\/new/);
assert.match(await run("/help"), /\/model/);
// /model: daemon 自己答, 绝不注入 pane (spawned / 注入类调用都不该出现)。
const spawnedBefore = spawned.length;
assert.match(await run("/model"), /当前模型: opus · effort high · cli claude$/);
assert.match(await run("/model sonnet"), /当前模型: opus .*不切换.*set_model/);
sessionInfoStub = undefined;
assert.match(await run("/model"), /当前无活会话.*默认模型/);
assert.equal(spawned.length, spawnedBefore, "/model never spawns or injects");

const sessions = closure(inbound, "const renderSessionsList =", "// /peers —");
const renderSessions = new Function(transpile(`${sessions}\nreturn renderSessionsList;`))();
assert.equal(renderSessions([], ""), "[agentteam] 未发现正在运行的 Agent 会话");
assert.equal(renderSessions([{ cli: "codex", label: "🧙", sessionId: "12345678abcdef", cwd: "/repo/current" }], "12345678abcdef"),
  "[agentteam] 正在运行的会话：\n🧙 `12345678` current ⬅️ 当前");
const preview = renderSyncReport({ cwd: "/repo", roots: ["claude", "codex"], items: [{ key: "file", status: "copy", targets: ["codex"] }], applied: false } as any);
assert.match(preview, /预演模式,未写入。$/);
assert.doesNotMatch(preview, /执行同步|cfgsync apply/);
assert.equal(renderAccounts(cfg, []), "[agentteam] 还没有绑定微信。");
assert.doesNotMatch(renderAccounts(cfg, [{ chatId: "wx_test", state: "live", outbox: [] }] as any), /\/wx bind|\/wx unbind/);
console.log("Slash replies: concise results, preserved errors and actions, no random or instructional tips");
