// store 规模 / pane 普查 / 趋势行 / metrics.jsonl 轮转 / statusBody 展开 statusExtra。
// 运行: npx tsx tests/store-metrics.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statusBody } from "../daemon/http.js";
import { appendJsonlRotating, createPaneCensus, dirTally, fdCount, memo, metricsLine, parsePaneCensus, startMetricsSampler, storeSizes } from "../daemon/store-metrics.js";

const base = mkdtempSync(join(tmpdir(), "store-metrics-"));
const rooms = join(base, "rooms");
mkdirSync(rooms);
writeFileSync(join(rooms, "a.jsonl"), "x".repeat(100));
writeFileSync(join(rooms, "b.jsonl"), "y".repeat(50));
writeFileSync(join(rooms, "c.jsonl.tmp"), "ignored");

assert.deepEqual(dirTally(rooms, ".jsonl"), { files: 2, bytes: 150 });
assert.deepEqual(dirTally(join(base, "nope"), ".jsonl"), { files: 0, bytes: 0 });
assert.ok((fdCount() ?? 1) > 0);

// pane 普查: shell 之外都算 CLI; tmux 失败保留上一份
assert.deepEqual(parsePaneCensus("bash\nclaude\nbash\n-zsh\nnode\n\n", 7), { at: 7, total: 5, cli: 2 });
let out = { ok: true, stdout: "claude\nbash\n" };
const census = createPaneCensus(async () => out, () => 99);
assert.equal(census.get(), undefined);
await census.refresh();
assert.deepEqual(census.get(), { at: 99, total: 2, cli: 1 });
out = { ok: false, stdout: "" };
await census.refresh();
assert.equal(census.get()?.total, 2, "tmux 问不出来 = 保留上一份, 不写成 0");

// store 规模
const sizes = storeSizes({
  roomsDir: rooms,
  archived: () => [{ gzSize: 10 }, { gzSize: 5 }],
  wizards: () => 3,
  files: { "wizards.json": join(base, "wizards.json"), "x.json": join(rooms, "a.jsonl") },
});
assert.deepEqual(sizes, { rooms: { files: 2, bytes: 150, archived: 2, archivedGzBytes: 15 }, wizards: 3, fileBytes: { "wizards.json": null, "x.json": 100 } });

// memo: TTL 内不重算
let n = 0, clock = 0;
const m = memo(10, () => ++n, () => clock);
m(); m(); clock = 11; m();
assert.equal(n, 2);

// metrics.jsonl 轮转: 超过上限 → 当前文件变 .1, 只留 1 份, 新文件从头
const mf = join(base, "metrics.jsonl");
for (let i = 0; i < 5; i++) appendJsonlRotating(mf, { i, pad: "z".repeat(40) }, 200);
assert.ok(existsSync(mf + ".1"), "轮转出 .1");
assert.equal(existsSync(mf + ".2"), false, "只留 1 份");
const cur = readFileSync(mf, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { i: number });
const old = readFileSync(mf + ".1", "utf8").trim().split("\n").map((l) => JSON.parse(l) as { i: number });
assert.equal(cur.at(-1)!.i, 4);
assert.ok(old.length >= 1 && cur.length >= 1);
assert.equal(appendJsonlRotating(join(base, "no/such/dir/m.jsonl"), { a: 1 }).error !== undefined, true, "写失败只返回错误, 不抛");

// 趋势行: 字段齐全, 取走 loop-lag 峰值
let peaks = 0;
const deps = {
  file: join(base, "t.jsonl"),
  loopLag: { takePeak: () => { peaks++; return { p99: 12, max: 345 }; } },
  sizes: () => sizes, census,
  latency: { p50: (t: string) => (t === "wizard_roster" ? 800 : undefined), count: (t: string) => (t === "wizard_roster" ? 5 : 0) },
  bg: { recent: () => [{ name: "room-overdue", count: 5, maxMs: 90, maxSyncMs: 80 }] },
  everyMs: 50, now: () => 1_700_000_000_000,
};
const line = metricsLine(deps, 1_700_000_000_000) as Record<string, any>;
assert.equal(line.loopLagMs.max, 345);
assert.equal(line.panes.total, 2);
assert.equal(line.rooms.archived, 2);
assert.equal(line.wizards, 3);
assert.equal(line.toolP50Ms.wizard_roster.p50, 800);
assert.equal(line.toolP50Ms.delegate.p50, null);
assert.equal(line.slowTasks[0].name, "room-overdue");
assert.ok(line.rssMb > 0);
assert.ok(typeof line.at === "string" && line.ts === 1_700_000_000_000);
assert.equal(peaks, 1);

// 采样器: 首行很快落盘, 之后按间隔继续, 停掉就不再写
out = { ok: true, stdout: "claude\n" };
const stop = startMetricsSampler(deps, 10);
await new Promise((r) => setTimeout(r, 200));
stop();
const rows = readFileSync(deps.file, "utf8").trim().split("\n");
assert.ok(rows.length >= 2, `首行 + 周期行, got ${rows.length}`);
const after = rows.length;
await new Promise((r) => setTimeout(r, 150));
assert.equal(readFileSync(deps.file, "utf8").trim().split("\n").length, after, "stop 后不再写");

// /status: 给了 statusExtra 就展开, 不给就没有 (兼容旧调用方)
const fakeWs = { client: { isConnected: true }, status: () => ({}) } as never;
const cfg = { wrc: { defaultCli: "claude" }, bot: { botId: "b" }, defaultChat: "", daemon: { logFile: "/tmp/x.log", stateDir: "/tmp/wz-st" } } as never;
const body = statusBody(cfg, fakeWs, "/src", undefined, undefined, { get: () => ({ store: sizes, process: { rssMb: 1, fd: 2 } }) });
assert.deepEqual((body.store as typeof sizes).rooms, sizes.rooms);
assert.equal("store" in statusBody(cfg, fakeWs, "/src"), false);

rmSync(base, { recursive: true, force: true });
console.log("store-metrics ok");
