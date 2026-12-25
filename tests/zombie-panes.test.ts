// 僵尸 pane 回收: 判据 (纯函数) + 一拍的行为 (两拍确认 / 复核 / 先记索引再杀 / 绑定与异常一律不动)
// 运行: npx tsx tests/zombie-panes.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendReclaimed, childCounts, createZombiePaneReaper, ownersOf, PANE_FORMAT, parsePaneRows, procStartedAtMs, skipReason, treeHasIn,
  type BindingRef, type ProcRow, type ReclaimedRecord, type ZPane,
} from "../daemon/zombie-panes.js";

const HOUR = 3600_000;
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const IDLE = 6 * HOUR;

const pane = (over: Partial<ZPane> = {}): ZPane => ({
  id: "%1", pid: 100, command: "bash", managed: true, session: "corps", window: "Alice", windowPanes: 1,
  cwd: "/w", activityMs: NOW - 10 * HOUR, dead: false, watched: false, ...over,
});
const ctx = (over: Partial<{ mainSessions: readonly string[]; now: number; idleMs: number; childCount: number; owners: number }> = {}) =>
  ({ mainSessions: ["corps"], now: NOW, idleMs: IDLE, childCount: 0, owners: 0, ...over });

// ── parsePaneRows ──────────────────────────────────────────
const line = (f: string[]): string => f.join("\t");
const act = String(Math.floor((NOW - 10 * HOUR) / 1000));
const good = line(["%12", "4242", "bash", "1", "corps", "Alice", "1", act, "0", "0", "1", "/home/u/p"]);
assert.equal(PANE_FORMAT.split("\t").length, 12, "格式串与解析列数一致");
{
  const [r, ...rest] = parsePaneRows(good + "\n");
  assert.equal(rest.length, 0);
  assert.deepEqual(r, { id: "%12", pid: 4242, command: "bash", managed: true, session: "corps", window: "Alice", windowPanes: 1, cwd: "/home/u/p", activityMs: (NOW - 10 * HOUR), dead: false, watched: false });
}
assert.equal(parsePaneRows(line(["%1", "9", "bash", "", "corps", "w", "1", act, "0", "0", "0", "/p"]))[0]?.managed, false, "无 @corps_managed = 不是我们的");
assert.equal(parsePaneRows(line(["%1", "9", "bash", "1", "corps", "w", "1", act, "0", "2", "1", "/p"]))[0]?.watched, true, "session 有人 attach 且是当前窗口 = 在被看");
assert.equal(parsePaneRows(line(["%1", "9", "bash", "1", "corps", "w", "1", act, "0", "2", "0", "/p"]))[0]?.watched, false, "attach 了但不是这个窗口");
assert.equal(parsePaneRows(line(["%1", "9", "bash", "1", "corps", "w", "1", "", "0", "0", "0", "/p"]))[0]?.activityMs, 0, "活动时间读不出 = 0");
assert.deepEqual(parsePaneRows("garbage\n%1\t9\n\n"), [], "坏行 / 字段数不对的行丢弃");
assert.deepEqual(parsePaneRows(line(["%1", "9", "bash", "1", "corps", "a\tb", "1", act, "0", "0", "0", "/p"])), [], "窗口名含 tab → 列数多出来, 整行丢弃 (fail closed)");
assert.deepEqual(parsePaneRows(line(["%1", "0", "bash", "1", "corps", "w", "1", act, "0", "0", "0", "/p"])), [], "pid 非法丢弃");
assert.equal(parsePaneRows(good.replace("bash", "bash") + "\r\n")[0]?.cwd, "/home/u/p", "CRLF");

// ── skipReason: 每一条判据单独翻转都必须不收 ───────────────
assert.equal(skipReason(pane(), ctx()), undefined, "基线: 全部满足 = 可收");
assert.equal(skipReason(pane(), ctx({ idleMs: 0 })), "disabled");
assert.equal(skipReason(pane({ session: "corps-warm" }), ctx()), "other-session", "暖 shell 池 / 备用 CLI 住 -warm session");
assert.equal(skipReason(pane({ session: "mine" }), ctx()), "other-session", "用户自己的 session");
assert.equal(skipReason(pane({ managed: false }), ctx()), "unmanaged", "用户手开的 pane 没有 @corps_managed");
assert.equal(skipReason(pane({ dead: true }), ctx()), "dead");
for (const cmd of ["claude", "codex", "node", "vim", "tail", "python3", "bashful", "claude-internal"]) {
  assert.equal(skipReason(pane({ command: cmd }), ctx()), "not-shell", `前台是 ${cmd} 不收`);
}
for (const cmd of ["bash", "zsh", "sh", "fish", "dash", "ksh", "-bash"]) assert.equal(skipReason(pane({ command: cmd }), ctx()), undefined, `${cmd} 算 shell`);
assert.equal(skipReason(pane({ windowPanes: 2 }), ctx()), "shared-window", "同窗口有别的 pane (用户分屏)");
assert.equal(skipReason(pane({ windowPanes: 0 }), ctx()), "shared-window", "窗口 pane 数读不出");
assert.equal(skipReason(pane({ watched: true }), ctx()), "watched");
assert.equal(skipReason(pane({ activityMs: 0 }), ctx()), "activity-unknown", "认不出就不动");
assert.equal(skipReason(pane({ activityMs: NOW - IDLE + 1 }), ctx()), "recent", "刚好差 1ms 到阈值");
assert.equal(skipReason(pane({ activityMs: NOW - IDLE }), ctx()), undefined, "恰好到阈值可收");
assert.equal(skipReason(pane({ activityMs: NOW + 5000 }), ctx()), "recent", "时钟漂移 (活动时间在未来) 当作刚有动静");
assert.equal(skipReason(pane(), ctx({ childCount: 1 })), "has-process", "bash 下有任何子进程 (agent CLI / vim / 后台任务)");
assert.equal(skipReason(pane(), ctx({ owners: 1 })), "bound");

// ── ownersOf / childCounts / treeHasIn ─────────────────────
const refs: BindingRef[] = [
  { target: "chat:a#Alice", sessionId: "s1", pane: "%7", window: "Alice", pid: "700", cliPid: 701 },
  { target: "chat:a#Bob", sessionId: "s2", window: "Bob", pid: "" },
];
const procs = new Map<number, ProcRow>([
  [100, { ppid: 1, cmd: "bash" }], [200, { ppid: 1, cmd: "bash" }], [201, { ppid: 200, cmd: "claude" }],
  [300, { ppid: 1, cmd: "bash" }], [301, { ppid: 300, cmd: "sh" }], [302, { ppid: 301, cmd: "claude" }],
]);
const tree = treeHasIn(procs);
assert.equal(tree(300, 302), true);
assert.equal(tree(300, 999), false);
assert.equal(tree(100, 302), false, "别的 pane 的进程不算");
assert.deepEqual([...childCounts(procs)].sort(), [[1, 3], [200, 1], [300, 1], [301, 1]]);
assert.equal(ownersOf(pane({ id: "%7", pid: 1 }), refs, tree).length, 1, "pane id 等值 = 认领");
assert.equal(ownersOf(pane({ id: "%99", pid: 700 }), refs, tree).length, 1, "shell pid 等值 = 认领 (即使 pane id 已换)");
assert.equal(ownersOf(pane({ id: "%99", pid: 300 }), [{ target: "t", cliPid: 302 }], tree).length, 1, "CLI pid 还在进程树里 = 认领");
assert.equal(ownersOf(pane({ id: "%99", pid: 100, window: "Alice" }), refs, tree).length, 0, "窗口名相同不算认领 (同一 wizard 每次重生都换 pane)");
assert.equal(ownersOf(pane({ id: "%99", pid: 100, window: "Bob" }), refs, tree).length, 0, "空 pid 的记录不会等值匹配任何 pane");
assert.equal(ownersOf(pane({ id: "%99", pid: 100 }), [{ target: "t", cliPid: 0 }], tree).length, 0);

// ── 一拍的行为 ─────────────────────────────────────────────
const logs: { level: string; obj: any; msg: string }[] = [];
const log: any = { child: () => log };
for (const level of ["debug", "info", "warn", "error"]) log[level] = (obj: any, msg: string) => logs.push({ level, obj, msg });

interface World { panes: ZPane[]; procs: Map<number, ProcRow>; refs: BindingRef[] }
const mkWorld = (): World => ({
  // %1 孤儿壳 (可收) · %2 现役 claude · %3 绑定认领的空壳 (shell pid 等值) · %4 刚起的壳 · %5 无标记 (用户的) · %6 bash 下有 tail · %7 暖池 · %8 又一块孤儿壳
  panes: [
    pane({ id: "%1", pid: 100, window: "Alice" }),
    pane({ id: "%2", pid: 200, command: "claude", window: "Alice" }),
    pane({ id: "%3", pid: 300, window: "Bob" }),
    pane({ id: "%4", pid: 400, window: "New", activityMs: NOW - 30_000 }),
    pane({ id: "%5", pid: 500, managed: false }),
    pane({ id: "%6", pid: 600 }),
    pane({ id: "%7", pid: 700, session: "corps-warm" }),
    pane({ id: "%8", pid: 800, window: "Carol" }),
  ],
  procs: new Map<number, ProcRow>([
    [100, { ppid: 1, cmd: "bash" }], [200, { ppid: 1, cmd: "claude" }], [300, { ppid: 1, cmd: "bash" }], [400, { ppid: 1, cmd: "bash" }],
    [500, { ppid: 1, cmd: "bash" }], [600, { ppid: 1, cmd: "bash" }], [601, { ppid: 600, cmd: "tail -f x" }], [700, { ppid: 1, cmd: "bash" }], [800, { ppid: 1, cmd: "bash" }],
  ]),
  refs: [
    { target: "chat:a#Alice", sessionId: "sA", pane: "%2", window: "Alice", pid: "200" },
    { target: "chat:a#Bob", sessionId: "sB", window: "Bob", pid: "300" },
  ],
});

const harness = (w: World, over: { perScan?: number; idleMs?: number; recordThrows?: boolean; killFails?: Set<string>; now?: () => number } = {}) => {
  const killed: string[] = [];
  const recorded: ReclaimedRecord[] = [];
  const order: string[] = [];
  const reaper = createZombiePaneReaper({
    log, now: over.now ?? (() => NOW), mainSessions: () => ["corps"], idleMs: () => over.idleMs ?? IDLE, perScan: () => over.perScan ?? 10,
    listPanes: async () => ({ ok: true, panes: w.panes }),
    probe: async (id) => w.panes.find((p) => p.id === id),
    procs: async () => w.procs,
    bindings: () => w.refs,
    startedAt: () => NOW - 100 * HOUR,
    record: (r) => { order.push("record:" + r.pane); if (over.recordThrows) throw new Error("disk full"); recorded.push(r); },
    killPane: async (id) => { order.push("kill:" + id); if (over.killFails?.has(id)) return { ok: false, reason: "nope" }; killed.push(id); return { ok: true }; },
  });
  return { reaper, killed, recorded, order };
};

{
  const w = mkWorld();
  const h = harness(w);
  const s1 = await h.reaper.scan();
  assert.deepEqual(h.killed, [], "第一拍只记候选, 不动手 (两拍确认)");
  assert.equal(s1.candidates, 2, "%1 与 %8 是候选");
  assert.deepEqual(s1.skipped, { "not-shell": 1, bound: 1, recent: 1, unmanaged: 1, "has-process": 1, "other-session": 1 });
  const s2 = await h.reaper.scan();
  assert.deepEqual(h.killed, ["%1", "%8"], "第二拍仍是候选才收; 现役 claude / 被绑定认领的 / 刚起的 / 无标记 / 有子进程 / 暖池一个都不碰");
  assert.equal(s2.reclaimed, 2);
  assert.deepEqual(h.order, ["record:%1", "kill:%1", "record:%8", "kill:%8"], "先记索引再杀");
  const r = h.recorded[0]!;
  assert.equal(r.pane, "%1"); assert.equal(r.shellPid, 100); assert.equal(r.window, "Alice"); assert.equal(r.cwd, "/w"); assert.equal(r.session, "corps");
  assert.equal(r.idleMin, 600); assert.equal(r.at, new Date(NOW).toISOString());
  assert.equal(r.lastActivityAt, new Date(NOW - 10 * HOUR).toISOString()); assert.equal(r.startedAt, new Date(NOW - 100 * HOUR).toISOString());
  assert.deepEqual(r.boundTo, [], "它没有绑定");
  assert.deepEqual(r.sameWindow, [{ target: "chat:a#Alice", sessionId: "sA", pane: "%2" }], "线索: 同窗口名的后来绑定, 可 --resume 找回上下文");
  assert.deepEqual(h.recorded[1]!.sameWindow, [], "窗口名没有任何绑定 = 空线索");
  assert.ok(logs.some((l) => l.level === "info" && l.obj.reclaimed === 2), "有回收就一行 info 汇总");
}

{ // 每拍上限: 余下的留给下一拍
  const w = mkWorld(); const h = harness(w, { perScan: 1 });
  await h.reaper.scan(); await h.reaper.scan();
  assert.deepEqual(h.killed, ["%1"]);
  await h.reaper.scan();
  assert.deepEqual(h.killed, ["%1", "%8"], "第三拍补上 (%8 已经历两拍确认, %1 已不在候选里)");
}

{ // 候选在两拍之间变了 (pid 换了 / 有了新输出) = 重新数
  const w = mkWorld(); const h = harness(w);
  await h.reaper.scan();
  w.panes = w.panes.map((p) => (p.id === "%1" ? { ...p, activityMs: p.activityMs + 1000 } : p.id === "%8" ? { ...p, pid: 801 } : p));
  w.procs.set(801, { ppid: 1, cmd: "bash" });
  await h.reaper.scan();
  assert.deepEqual(h.killed, [], "活动时间动了 / pid 变了 → 不是静止的, 重新数");
  await h.reaper.scan();
  assert.deepEqual(h.killed, ["%1", "%8"], "之后连续静止两拍才收");
}

{ // 复核: 确认之后、动手之前绑定认领了它 (比如 respawn 把绑定指回来) → 放过
  const w = mkWorld(); const h = harness(w);
  await h.reaper.scan();
  w.refs = [...w.refs, { target: "chat:a#Alice", sessionId: "sA", pane: "%1", window: "Alice", pid: "100" }];
  await h.reaper.scan();
  assert.deepEqual(h.killed, ["%8"], "%1 被新绑定认领, 复核拦下; %8 照收");
  assert.ok(!h.recorded.some((r) => r.pane === "%1"), "拦下的不写索引");
}

{ // 复核: pane 在两拍之间起了 CLI (子进程出现) / 已经没了
  const w = mkWorld(); const h = harness(w);
  await h.reaper.scan();
  w.procs.set(101, { ppid: 100, cmd: "claude --resume x" });
  w.panes = w.panes.filter((p) => p.id !== "%8");
  await h.reaper.scan();
  assert.deepEqual(h.killed, [], "%1 里 CLI 起来了不收; %8 已经没了");
}

{ // 一个 pane 里 shell pid 在进程快照里找不到 = 认不出, 不动
  const w = mkWorld(); w.procs.delete(100);
  const h = harness(w);
  await h.reaper.scan(); await h.reaper.scan();
  assert.deepEqual(h.killed, ["%8"]);
}

{ // 写不了索引 = 不杀 (宁可留着), 且只 warn 一次
  logs.length = 0;
  const w = mkWorld(); const h = harness(w, { recordThrows: true });
  await h.reaper.scan(); await h.reaper.scan(); await h.reaper.scan();
  assert.deepEqual(h.killed, [], "索引写不进去就不杀");
  assert.equal(logs.filter((l) => l.level === "warn" && /reclaimed-panes/.test(l.msg)).length, 1, "只在状态变化时 warn 一次");
}

{ // kill 失败: 不当成已回收, 下一拍重试, 只 warn 一次
  logs.length = 0;
  const w = mkWorld(); const h = harness(w, { killFails: new Set(["%1"]) });
  await h.reaper.scan();
  const s = await h.reaper.scan();
  assert.equal(s.failed, 1); assert.equal(s.reclaimed, 1);
  await h.reaper.scan();
  assert.equal(logs.filter((l) => l.level === "warn" && l.obj.pane === "%1").length, 1);
  assert.ok(h.order.filter((o) => o === "kill:%1").length >= 2, "下一拍重试");
}

{ // tmux 问不出来 / 0 个 pane / 进程快照空 → 整拍不判, 也不累计确认
  const w = mkWorld();
  let mode: "ok" | "fail" | "empty" | "noprocs" = "ok";
  const killed: string[] = [];
  const reaper = createZombiePaneReaper({
    log, now: () => NOW, mainSessions: () => ["corps"], idleMs: () => IDLE, perScan: () => 10,
    listPanes: async () => (mode === "fail" ? { ok: false, error: "x" } : mode === "empty" ? { ok: true, panes: [] } : { ok: true, panes: w.panes }),
    probe: async (id) => w.panes.find((p) => p.id === id),
    procs: async () => (mode === "noprocs" ? new Map() : w.procs),
    bindings: () => w.refs, record: () => {}, killPane: async (id) => { killed.push(id); return { ok: true }; },
  });
  await reaper.scan();                       // 第 1 拍: 记候选
  for (const m of ["fail", "empty", "noprocs"] as const) { mode = m; await reaper.scan(); }
  mode = "ok";
  assert.deepEqual(killed, [], "异常拍什么也不做");
  await reaper.scan();
  assert.deepEqual(killed, ["%1", "%8"], "异常拍不清候选也不加次数: 恢复后的第一个正常拍 = 第二次确认");
}

{ // 关着 (idleMin = 0): 什么都不做, 也不碰 tmux
  const w = mkWorld(); let listed = 0;
  const reaper = createZombiePaneReaper({
    log, now: () => NOW, mainSessions: () => ["corps"], idleMs: () => 0, perScan: () => 10,
    listPanes: async () => { listed++; return { ok: true, panes: w.panes }; },
    probe: async () => undefined, procs: async () => w.procs, bindings: () => w.refs, record: () => {}, killPane: async () => ({ ok: true }),
  });
  await reaper.scan(); await reaper.scan();
  assert.equal(listed, 0);
}

{ // 阈值现读: 先关后开, 关着的那几拍不累计确认
  const w = mkWorld(); let idle = 0; const killed: string[] = [];
  const reaper = createZombiePaneReaper({
    log, now: () => NOW, mainSessions: () => ["corps"], idleMs: () => idle, perScan: () => 10,
    listPanes: async () => ({ ok: true, panes: w.panes }), probe: async (id) => w.panes.find((p) => p.id === id),
    procs: async () => w.procs, bindings: () => w.refs, record: () => {}, killPane: async (id) => { killed.push(id); return { ok: true }; },
  });
  await reaper.scan(); await reaper.scan();
  idle = IDLE;
  await reaper.scan();
  assert.deepEqual(killed, [], "刚打开的第一拍只是候选");
  await reaper.scan();
  assert.deepEqual(killed, ["%1", "%8"]);
}

// ── 索引文件: 追加 JSONL, 目录不在就建 ─────────────────────
{
  const dir = mkdtempSync(join(tmpdir(), "zombie-"));
  try {
    const file = join(dir, "nested", "reclaimed-panes.jsonl");
    const rec = (pane: string): ReclaimedRecord => ({ at: "t", pane, shellPid: 1, session: "corps", window: "w", cwd: "/c", lastActivityAt: "t0", idleMin: 5, boundTo: [], sameWindow: [] });
    appendReclaimed(file, rec("%1")); appendReclaimed(file, rec("%2"));
    const rows = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => r.pane), ["%1", "%2"]);
    assert.equal(existsSync(file), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ── procStartedAtMs: Linux 上读自己 ≈ 进程启动时刻 ─────────
if (process.platform === "linux") {
  const t = procStartedAtMs(process.pid);
  assert.ok(t && t < Date.now() && t > Date.now() - 24 * HOUR, "自己的启动时刻在过去 24h 内");
  assert.equal(procStartedAtMs(2 ** 22 + 12345), undefined, "不存在的 pid = undefined");
}

console.log("zombie-panes tests passed");
