// 回归: 刚起的会话在收到第一句话前被误判「没有会话」→ 反复重建 pane → 旧会话 chat_reply 报
// cannot resolve caller session (2026-11-28 现场, 群 workspace / user:admin, /new 之后连续三条)。
// 运行: npx tsx tests/fresh-session-rebind.test.ts
//
// 现场链条 (daemon.log 1795833086~1795833204):
//   /new attach %807 → 0.8s 后 pane cap 清扫把它 `detach(…, "pane cap (recent)")` (recent 分支只
//   detach 不减 over, 一轮把所有 recent target 都 detach 光) → 新会话还没 transcript, hasMirrorTarget
//   只看 transcript 存不存在 → false → inbound 门因 freshSteward 从不清而再起 %808 → 起 pane 的几秒里
//   room 泵 restoreFromStore 把旧 %807 认回来贴了话 → %808 attach 把 target 抢走 (target reassigned)
//   → %807 的会话调工具时 resolveSelf 查不到 → 400。再来一遍 (%809)。
// 这里钉五件事, 每件都跑真源码 (切片 + 注入假依赖) 或真 inbound 路由:
//   ① pane cap 不 detach 最近活跃的 target (含没 transcript 的新绑定), 也不会一轮 detach 光;
//   ② hasMirrorTarget: 出生中 / store 有记录且 pane 的进程还活着 (哪怕 transcript 还没写) 都算有会话;
//   ③ 出生中的 target, 投递 (injectText / dispatch) 先等出生落定再取绑定, 不 restore 旧 pane;
//   ④ 两条入站连发、第二条在第一条 spawn 未完成时到达: 只起一个 pane, 两条都贴进它;
//   ⑤ 领主新化身首次起会话成功后 freshSteward 清掉: /new 或首条裸文本之后, 绑定一时不在内存里,
//      后续裸文本不再触发新 spawn。
import { isOurTmuxSession } from "../shared/tmux-session.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";
import { installInboundRouter } from "../daemon/inbound.js";

const src = readFileSync(new URL("../daemon/mirror-bridge.ts", import.meta.url), "utf8");
const slice = (from: string, to: string): string => {
  const a = src.indexOf(from);
  const b = a >= 0 ? src.indexOf(to, a) : -1;
  assert.ok(a >= 0 && b > a, `mirror-bridge 切片缺失: ${from}`);
  return src.slice(a, b);
};
const compile = (body: string): string =>
  ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
/** 对象字面量里的一个属性 (`name: async (…) => {…},`) → 可调用的函数。 */
const property = (from: string, to: string, deps: Record<string, unknown>): any => {
  const body = slice(from, to).trimEnd().replace(/,$/, "");
  const fn = new Function(...Object.keys(deps), compile(`return ({ ${body} });`));
  return Object.values(fn(...Object.values(deps)))[0];
};
const silent = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {}, child: () => silent };
const HOUR = 3_600_000;

// ── ① pane cap 清扫 ────────────────────────────────────────────────
{
  const now = Date.now();
  type Fake = { target: string; pane: string; activeAt: number };
  const run = async (fakes: Fake[], max: number) => {
    const detached: string[] = [];
    const killed: string[] = [];
    const byTarget = new Map(fakes.map((f) => [f.target, { target: f.target, sessionId: `sid-${f.target}`, tmuxPane: f.pane }]));
    const reapOverflow = property("reapOverflow: async (max, skip)", "submitPane: async (target)", {
      paneSnapshot: async () => ({
        rows: fakes.map((f) => [f.pane, "", "corps", "1"]),
        watchedBy: new Map(fakes.map((f) => [f.pane, false])),
      }),
      putDownPane: async (pane: string) => { killed.push(pane); return undefined; },
      allTargets: () => fakes.map((f) => f.target),
      activeBackends: () => [],
      liveSessionPids: () => new Set<number>(),
      deps: { store: { all: () => ({}), get: () => undefined } },
      psSnap: async () => ({ kids: new Map(), etimes: new Map() }),
      cfg: { wrc: { tmuxPrefix: "corps" } },
      isOurTmuxSession,
      spawningPanes: new Set<string>(),
      paneOf: (t: string) => fakes.find((f) => f.target === t)?.pane ?? "",
      ORPHAN_GRACE_MS: 10 * 60_000,
      RECENT_TALK_MS: 24 * HOUR,
      log: silent,
      transcriptActiveAt: (t: string) => fakes.find((f) => f.target === t)?.activeAt ?? 0,
      byTarget,
      detach: (a: { target: string }) => { detached.push(a.target); byTarget.delete(a.target); },
    });
    const r = await reapOverflow(max, undefined);
    return { ...r, detached, killed, byTarget };
  };

  // 现场: 超上限、余下全是最近说过话的 target, 其中 user:admin 是刚 attach、还没 transcript 的新会话。
  const recent: Fake[] = Array.from({ length: 13 }, (_, i) => ({ target: `chat:g#w${i}`, pane: `%${700 + i}`, activeAt: now - HOUR }));
  const fresh: Fake = { target: "user:admin", pane: "%807", activeAt: 0 };
  const r1 = await run([...recent, fresh], 12);
  assert.deepEqual(r1.detached, [], "pane cap 不 detach 最近活跃的 target (刚起的新绑定尤其不行)");
  assert.deepEqual(r1.killed, [], "最近活跃的 pane 不收");
  assert.ok(r1.byTarget.has("user:admin"), "刚 attach 的新会话在清扫之后仍绑在内存里");
  assert.ok(String(r1.skipped["user:admin"] ?? "").startsWith("recent"), "新会话记为 recent 跳过");

  // 有真正久未动的 target 时: 只收它们, 最近活跃的一个也不动 (不会一轮 detach 光)。
  const stale: Fake[] = [{ target: "chat:g#old1", pane: "%601", activeAt: now - 30 * HOUR }, { target: "chat:g#old2", pane: "%602", activeAt: now - 40 * HOUR }];
  const r2 = await run([...stale, ...recent, fresh], 12);
  assert.deepEqual(r2.reaped.slice().sort(), ["chat:g#old1", "chat:g#old2"], "久未动的照收");
  assert.deepEqual(r2.detached.slice().sort(), ["chat:g#old1", "chat:g#old2"], "只有被收掉 pane 的才 detach");
  assert.ok(r2.byTarget.has("user:admin") && recent.every((f) => r2.byTarget.has(f.target)), "recent 绑定全部留在内存里");
}

// ── ② hasMirrorTarget ─────────────────────────────────────────────
{
  const records = new Map<string, Record<string, unknown>>();
  const alive = new Set<number>();
  const births = new Set<string>();
  const onDisk = new Set<string>();
  const has = property("hasMirrorTarget: (principal) =>", "targetForSession: (sessionId)", {
    byTarget: new Map(),
    deps: { store: { get: (t: string) => records.get(t) } },
    existsSync: (p: string) => onDisk.has(p),
    expandHome: (p: string) => p,
    birthing: (t: string) => births.has(t),
    pidAlive: (n: number) => alive.has(n),
  }) as (t: string) => boolean;

  // 现场: store 有 /new 刚写的记录, pane 活着, transcript 要等第一句话才落盘。
  records.set("user:admin", { sessionId: "60bb7019", jsonlPath: "/p/60bb7019.jsonl", tmuxPane: "%807", tmuxPid: "4242" });
  alive.add(4242);
  assert.equal(has("user:admin"), true, "store 有记录 + pane 的 shell 还活着 → 有会话 (不因 transcript 未写误判)");
  alive.delete(4242);
  assert.equal(has("user:admin"), false, "pane 已死且没 transcript → 没有会话 (老行为)");
  records.set("user:admin", { sessionId: "60bb7019", jsonlPath: "/p/60bb7019.jsonl", tmuxPane: "%807", cliPid: 5151 });
  alive.add(5151);
  assert.equal(has("user:admin"), true, "没存 shell pid 时认 CLI pid");
  records.set("user:admin", { sessionId: "60bb7019", jsonlPath: "/p/60bb7019.jsonl", cliPid: 5151 });
  assert.equal(has("user:admin"), false, "记录里没有 pane (spawn-mode) 不靠 pid 认");
  onDisk.add("/p/60bb7019.jsonl");
  assert.equal(has("user:admin"), true, "transcript 在盘上 → 有会话 (老行为)");
  assert.equal(has("chat:new"), false, "无记录、不在出生 → 没有");
  births.add("chat:new");
  assert.equal(has("chat:new"), true, "出生中 (newSession / clone 还没 attach) → 算有, 别再起第二个");
}

// ── ③ + ④ 出生中的投递先等出生落定 ─────────────────────────────────
{
  type Att = { target: string; tmuxPane: string; sessionId: string };
  const byTarget = new Map<string, Att>();
  const restored: string[] = [];
  const pasted: Array<{ pane: string; text: string }> = [];
  // 旧会话 %807 仍在 store 里 (被换掉之前的那条): restore 会把它认回来 —— 出生中不许走这条。
  const restoreFromStore = async (t: string): Promise<Att | undefined> => {
    restored.push(t);
    const a = { target: t, tmuxPane: "%807", sessionId: "60bb7019" };
    byTarget.set(t, a);
    return a;
  };
  const birthBody = compile(slice("const birthInFlight = new Map", "const sidsClaimedByOthers") + "\n" + slice("const boundOrRestored = async", "\n  };\n") + "\n  };\nreturn { beginBirth, endBirth, birthing, boundOrRestored };");
  const { beginBirth, endBirth, birthing, boundOrRestored } = new Function("byTarget", "restoreFromStore", "BIRTH_WAIT_MS", birthBody)(byTarget, restoreFromStore, 5_000);

  // 一次 newSession: 出生窗口 ~ spawnTmux 的几秒, 结束时 attach 新 pane %808。
  let spawns = 0;
  const newSession = async (t: string, release: Promise<void>) => {
    spawns++;
    beginBirth(t);
    try { await release; byTarget.set(t, { target: t, tmuxPane: `%${807 + spawns}`, sessionId: "92948999" }); } finally { endBirth(t); }
  };
  // 模拟 inbound 门 + 投递: 没有会话才起 (hasMirrorTarget 的「出生中算有」见 ②), 然后投递。
  const deliver = async (t: string, text: string) => {
    const a = await boundOrRestored(t);
    if (a) pasted.push({ pane: a.tmuxPane, text });
  };
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const first = newSession("user:admin", gate).then(() => deliver("user:admin", "/new 之后第一句"));
  assert.equal(birthing("user:admin"), true);
  // 第二条在第一条 spawn 未完成时到达: 出生中 → 不起新 pane, 投递等出生落定。
  const second = (birthing("user:admin") || byTarget.has("user:admin") ? Promise.resolve() : newSession("user:admin", Promise.resolve()))
    .then(() => deliver("user:admin", "分析如下的报告"));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(pasted, [], "出生未落定前不投递 (不贴进旧 pane)");
  release();
  await Promise.all([first, second]);
  assert.equal(spawns, 1, "只起一个 pane");
  assert.deepEqual(restored, [], "出生中不 restoreFromStore 旧绑定");
  assert.deepEqual(pasted.map((p) => p.pane), ["%808", "%808"], "两条都贴进新起的同一个 pane");
  assert.equal(birthing("user:admin"), false);

  // 出生卡死也不能把投递永远挂住: 等到上限就按老路走 (restore)。
  const stuck = new Function("byTarget", "restoreFromStore", "BIRTH_WAIT_MS", birthBody)(new Map(), restoreFromStore, 30);
  stuck.beginBirth("chat:stuck");
  const t0 = Date.now();
  const got = await stuck.boundOrRestored("chat:stuck");
  assert.ok(Date.now() - t0 >= 25, "确实等过出生");
  assert.equal(got?.tmuxPane, "%807", "超时后退回 restore");
}
// 两条投递路径都走它 (源码钉: 别让 dispatch / injectText 其中一条绕过去)。
{
  const inject = slice("injectText: async (target, text, opts) =>", "if (!a) return unattachedVerdict(");
  assert.ok(inject.includes("await boundOrRestored(target, permission)"), "injectText 经 boundOrRestored 取绑定");
  const dispatch = slice("dispatch: async ({ principal", "本聊天还没有会话");
  assert.ok(dispatch.includes("await boundOrRestored(principal)"), "dispatch 经 boundOrRestored 取绑定");
}

// ── ⑤ freshSteward 首次起会话成功后清掉 (inbound 端到端) ───────────────
{
  const ROOT = mkdtempSync(join(tmpdir(), "fresh-rebind-"));
  const store = bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
  store.upsert("user:home", { identity: "user:home", name: "gsw", description: "全局领主", kind: "global-steward", bornAt: 1, workspace: "/repo/home" });
  const cfg = ConfigSchema.parse({
    bot: { botId: "test", secret: "test" },
    daemon: { stateDir: join(ROOT, "state") },
    wrc: { allowFrom: ["user:tester"] },
  });
  const handlers = new Map<string, (f: unknown) => Promise<void>>();
  const spawned: string[] = [];
  const dispatched: string[] = [];
  const attached = new Set<string>();
  const bridge = {
    hasMirrorTarget: (t: string) => attached.has(t),
    status: () => ({ mirrors: [] }),
    getCwd: () => ({ runningCwd: "", pendingCwd: "", defaultCwd: "" }),
    newSession: async (target: string) => { spawned.push(target); attached.add(target); return { ok: true, sessionId: `s${spawned.length}` }; },
    dispatch: async (a: { principal: string }) => { dispatched.push(a.principal); },
    chatRoster: () => [],
    peers: async () => [],
    interruptPane: async () => ({ ok: true }),
    killPane: async () => ({ ok: true }),
    submitPane: async () => ({ ok: true }),
  };
  const client = { on: (e: string, h: (f: unknown) => Promise<void>) => handlers.set(e, h), replyStream: async () => ({}) };
  installInboundRouter(client as never, cfg, pino({ level: "silent" }), bridge as never, join(ROOT, "unused.jsonc"), (() => {}) as never);
  const frame = (text: string) => ({ headers: { req_id: text }, body: { msgid: `${text}-${Math.random()}`, chattype: "single", from: { userid: "tester" }, msgtype: "text", text: { content: text } } });

  // 首条裸文本: 领主在本聊天新开化身, 起一次会话。
  await handlers.get("message.text")!(frame("你好"));
  assert.equal(spawned.length, 1, "首条裸文本起一次化身会话");
  const target = spawned[0]!;
  assert.equal(dispatched.at(-1), target);
  // 绑定一时不在内存里 (pane cap / reload 之后、transcript 还没写): 下一条裸文本交给 dispatch 认回, 不再起新 pane。
  attached.delete(target);
  await handlers.get("message.text")!(frame("分析如下的报告"));
  assert.equal(spawned.length, 1, "freshSteward 已清: 裸文本不再触发第二次 spawn");
  assert.equal(dispatched.at(-1), target, "照常投给同一个化身 (由 dispatch 的 restore 认回)");

  // /new 后紧跟一条裸文本: /new 明确重开一次, 之后的裸文本不再重开。
  await handlers.get("message.text")!(frame("/new"));
  assert.equal(spawned.length, 2, "/new 显式重开");
  attached.delete(target);
  await handlers.get("message.text")!(frame("紧跟的一句"));
  assert.equal(spawned.length, 2, "/new 之后的裸文本不再起 pane");
  assert.equal(dispatched.at(-1), target);
}

console.log("fresh-session-rebind: pane cap 不 detach 新绑定 + hasMirrorTarget 认活 pane/出生中 + 出生中投递等落定 + freshSteward 清理 全过");
