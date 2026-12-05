import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock } from "node:test";
import ts from "typescript";
import { withPaneInput } from "../daemon/pane-input.js";

// Exercise the actual transport boundary with controlled physical I/O.
const source = readFileSync(new URL("../daemon/mirror-bridge.ts", import.meta.url), "utf8");
const start = source.indexOf("const inject = async (");
const end = source.indexOf("// ── Per-session injection queue", start);
assert(start >= 0 && end > start);
const code = ts.transpileModule(source.slice(start, end) + "\nreturn inject;", {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
type Result = { ok: boolean; reason?: string; retryable?: boolean; uncertain?: boolean };
type Guard = (phase?: "paste" | "submit") => boolean;
type Args = { tmuxTarget: string; text: string; guard?: Guard; requireIdle?: () => boolean; prepareText?: () => string; beforeInput?: () => void };
type Physical = (target: string, text: string, images: string[], log: unknown, fresh: boolean, backend: unknown, path: string, bypass: boolean, guard: Guard, eventId?: string, sessionId?: string, physicalGuard?: (phase: "paste" | "submit") => Promise<boolean>) => Promise<Result>;
let physical: Physical = async () => ({ ok: true });
const inject = new Function("withPaneInput", "injectViaTmux", "injectViaSpawn", "backendForPath", code)(
  (pane: string, fn: Parameters<typeof withPaneInput>[1], opts: { guard?: Guard }) => withPaneInput(pane, fn, { ...opts, timeoutMs: 100 }),
  (...args: Parameters<Physical>) => physical(...args),
  async () => ({ ok: false, reason: "spawn exited" }),
  () => ({}),
) as (args: Args) => Promise<Result>;
const args: Args = { tmuxTarget: "%delivery", text: "receipt" };
const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
};
const drain = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const retryable = (r: Result) => { assert.equal(r.ok, false); assert.equal(r.retryable, true); assert.notEqual(r.uncertain, true); };
const uncertain = (r: Result) => { assert.equal(r.uncertain, true); assert.notEqual(r.retryable, true); };

let prepared = 0, activated = 0;
const delivery: Args = { ...args, prepareText: () => { prepared++; return "rendered"; }, beforeInput: () => { activated++; } };
retryable(await inject({ ...delivery, requireIdle: () => false }));
assert.equal(prepared, 0);
assert.equal(activated, 0);
const lane = deferred();
let idle = true;
const held = withPaneInput(args.tmuxTarget, () => lane.promise);
const queued = inject({ ...delivery, requireIdle: () => idle });
idle = false;
lane.release();
await held;
retryable(await queued);
assert.equal(prepared, 0, "idle must be checked after acquiring the physical pane");

// A pre-paste failure must not leave a seal or unmute the next real turn.
physical = async () => ({ ok: false, reason: "load failed" });
retryable(await inject(delivery));
assert.equal(activated, 0);
physical = async (_p, text, _i, _l, _f, _b, _j, _m, guard) => {
  assert.equal(text, "rendered");
  assert.equal(guard("paste"), true);
  assert.equal(guard("submit"), true);
  return { ok: true };
};
assert.equal((await inject(delivery)).ok, true);
assert.equal(activated, 1, "stamp once before input, not on every Enter");

for (const phase of ["paste", "submit"] as const) {
  physical = async (_p, _t, _i, _l, _f, _b, _j, _m, guard) => {
    assert(guard(phase));
    throw new Error("tmux disconnected after sending");
  };
  uncertain(await inject(args));
}
physical = async () => { throw new Error("preflight failed"); };
retryable(await inject(args));
physical = async () => ({ ok: true, uncertain: true });
uncertain(await inject(args));
physical = async () => ({ ok: false, uncertain: true });
uncertain(await inject(args));

// Permission/idle can change during readiness probes, before the first paste.
idle = true;
physical = async (_p, _t, _i, _l, _f, _b, _j, _m, guard, _eventId, _sessionId, physicalGuard) => {
  idle = false;
  assert.equal(await physicalGuard!("paste"), false);
  return { ok: false, reason: "busy now" };
};
retryable(await inject({ ...args, requireIdle: () => idle }));
// Default `now` remains allowed on a busy pane.
physical = async (_p, _t, _i, _l, _f, _b, _j, _m, guard) => ({ ok: guard("paste") });
assert.equal((await inject(args)).ok, true);

mock.timers.enable({ apis: ["setTimeout"] });
try {
  const late = deferred();
  let lateSubmit = false;
  physical = async (_p, _t, _i, _l, _f, _b, _j, _m, guard) => {
    assert(guard("paste"));
    await late.promise;
    lateSubmit = guard("submit");
    return { ok: lateSubmit };
  };
  const running = inject(args);
  await drain();
  const behind = inject(args);
  mock.timers.tick(100);
  uncertain(await running);
  retryable(await behind);
  late.release();
  await drain();
  assert.equal(lateSubmit, false);
} finally { mock.timers.reset(); }

// Exercise injectText's real attribution callbacks, not just the transport API.
const peerStart = source.indexOf("    injectText: async (");
const peerEnd = source.indexOf("    interruptPane:", peerStart);
const peerCode = ts.transpileModule("return ({" + source.slice(peerStart, peerEnd) + "}).injectText;", {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const attachment = { sessionId: "sid", tmuxPane: "%delivery", jsonlPath: "test.jsonl", justSpawned: true, muteUntilInject: true, pendingFromCli: true, activePeerTurn: "old-task" };
const seals: unknown[] = [];
let notices = 0;
let noticeArgs: unknown[] = [];
const commits: string[] = [];
idle = false;
const env = {
  byTarget: new Map([["target", attachment]]), paneUsable: async () => true,
  // 投递取绑定的那一步 (出生中先等落定, 见 fresh-session-rebind); 这里绑定一直在内存里。
  boundOrRestored: async (t: string) => (t === "target" ? attachment : undefined),
  charterPrefixOf: () => "", setCharterPending: (a: { charterPending?: string }, c?: string) => { a.charterPending = c?.trim() || undefined; },
  renderTail: () => "", parseEnvelope: () => ({}), envelopeFor: () => "",
  listJsonls: () => [], dirname: () => ".", jsonlIsPostClearChild: () => false,
  // injectText 的注入前判定已换成三态 `probePane` (unknown 不再当 pane 死了去重生)。
  probePane: async () => ({ state: "session" }),
  cfg: {}, log: { child: () => ({}) }, noticeSuffixFor: (...a: unknown[]) => { notices++; noticeArgs = a; return " notice"; },
  noticeCommitFor: (_t: string, pasted: string) => commits.push(pasted),
  rememberInject() {}, touch: () => {}, pushSeal: (_a: unknown, seal: unknown) => seals.push(seal), sealKeys: (s: string) => [s],
  idleVerdict: () => idle, idleNow: async () => idle, isClearCommand: () => false, armSilentForkRebind() {}, inject,
};
const injectText = new Function(...Object.keys(env), peerCode)(...Object.values(env));
for (let i = 0; i < 3; i++) retryable(await injectText("target", "receipt", { requireIdle: true }));
assert.equal(notices, 0);
assert.equal(seals.length, 0);
assert.equal(attachment.muteUntilInject, true);
assert.equal(attachment.pendingFromCli, true);
idle = true;
physical = async () => ({ ok: false, reason: "load failed" });
retryable(await injectText("target", "receipt", { requireIdle: true }));
assert.equal(seals.length, 0);
assert.equal(attachment.muteUntilInject, true);
physical = async (_p, _t, _i, _l, _f, _b, _j, _m, guard) => {
  assert(guard("paste"));
  assert.equal(seals.length, 1, "seal precedes input becoming visible");
  assert.equal(attachment.muteUntilInject, false);
  assert(guard("submit"));
  return { ok: true };
};
assert.equal((await injectText("target", "receipt", { requireIdle: true })).ok, true);
assert.equal(seals.length, 1);
assert.equal(attachment.activePeerTurn, "old-task", "only transcript activation may replace the active peer turn");
// 唤醒尾巴 (room-hub 按触发行算的 steward hint / 点名提示): 原样交给 noticeSuffixFor 的 via / lead,
// 在 pane 放行后 prepareText 里才渲染 —— 不是 injectText 自己拼, 也不进账本行。
physical = async () => ({ ok: true });
const tail = { via: { human: { channel: "chat:G" } }, lead: [() => ({ text: "", keys: [] })] };
assert.equal((await injectText("target", "human line", { requireIdle: true, tail })).ok, true);
assert.equal(noticeArgs[2], tail.via, "tail.via 交给 noticeSuffixFor");
assert.equal(noticeArgs[3], tail.lead, "tail.lead 交给 noticeSuffixFor");
assert.equal((await injectText("target", "peer line", { requireIdle: true })).ok, true);
assert.equal(noticeArgs[2], undefined, "没有 tail 的注入 (同伴 / 回执 / 定时) 不带 via / lead");
assert.equal(noticeArgs[3], undefined);
// 确认成功才推进需要确认的提示 (类公告游标): 失败的那几次不 commit。
assert(commits.length > 0 && commits.every((c) => c.startsWith("peer line") || c.startsWith("human line") || c.startsWith("receipt")), "只在 r.ok 后 commit 贴进去的整段");
console.log("pane delivery: idle revalidation, attribution boundary, default interjection, retry evidence and timeout fencing passed");
