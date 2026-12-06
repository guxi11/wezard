// 实时发射: mirror 喂进来的 transcript 行 → 调用行 (c); 一轮收口 → 轮区间 (t); Σc.o 与 turn store 的 usage.output 一致。
// 运行: npx tsx tests/stats-live.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDetail, initDetailPersistence, recordCloseOpenTurns, recordStatsLine, recordTurnClose, recordTurnStart, recordTurnUsage } from "../daemon/detail.js";
import { statsDirOf, createStatsReader } from "../shared/stats-store.js";
import { parseStatLines, type TxLine } from "../shared/stats.js";

const dir = mkdtempSync(join(tmpdir(), "stats-live-"));
const SID = "11111111-aaaa-bbbb-cccc-222222222222", TARGET = "chat:wrLive";
const t0 = Date.now() - 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const asst = (at: number, id: string, out: number): TxLine => ({ type: "assistant", timestamp: iso(at), message: { id, model: "opus", usage: { input_tokens: 3, output_tokens: out, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } } });
const user = (at: number): TxLine => ({ type: "user", timestamp: iso(at) });
const rows = () => readdirSync(statsDirOf(dir)).filter((f) => f.endsWith(".jsonl")).flatMap((f) => parseStatLines(readFileSync(join(statsDirOf(dir), f), "utf8")));

try {
  initDetailPersistence(dir);
  recordTurnStart({ id: "turn1", target: TARGET, sessionId: SID, createdAt: t0 });
  // mirror 的两条路径: 每行 transcript 先喂统计, 再把 usage 记进 turn store (同一 message.id 的多行只入账一次)。
  const lines: Array<[TxLine, { id: string; out: number } | null]> = [
    [user(t0), null], [asst(t0 + 3000, "m1", 40), { id: "m1", out: 40 }], [asst(t0 + 3200, "m1", 40), { id: "m1", out: 40 }],
    [user(t0 + 4000), null], [asst(t0 + 9000, "m2", 120), { id: "m2", out: 120 }],
  ];
  for (const [l, u] of lines) {
    recordStatsLine(SID, TARGET, l);
    if (u) recordTurnUsage("turn1", { model: "opus", messageId: u.id, usage: { input: 3, output: u.out, cacheRead: 500, cacheWrite: 0, calls: 1 } });
  }
  assert.equal(rows().filter((r) => r.k === "c").length, 1, "m2 还挂着 (要等下一个 id 或收口才算收齐)");
  recordTurnClose("turn1");
  const got = rows();
  const calls = got.filter((r) => r.k === "c");
  assert.equal(calls.length, 2, "收口把最后一个调用写出去");
  const turn1 = getDetail("turn1");
  assert.equal(turn1?.kind === "turn" ? turn1.usage?.output : -1, calls.reduce((a, c) => a + (c.k === "c" ? c.o : 0), 0), "Σc.o = turn store 的 usage.output");
  assert.equal(calls[0]!.k === "c" && calls[0]!.w, TARGET, "实时行带 wizard target");
  const ts = got.filter((r) => r.k === "t");
  assert.equal(ts.length, 1, "一轮一行");
  assert.ok(ts[0]!.k === "t" && ts[0]!.s === t0 && ts[0]!.e >= t0 && ts[0]!.n === 2);
  // 重复收口 / 批量收尾不再写第二行
  recordTurnClose("turn1");
  recordCloseOpenTurns({ target: TARGET });
  assert.equal(rows().filter((r) => r.k === "t").length, 1, "已收口的轮不重复记");
  // 批量收尾 (reload 后遗留的开着的轮) 只记 scope 内的
  recordTurnStart({ id: "turn2", target: TARGET, sessionId: SID, createdAt: t0 + 20_000 });
  recordTurnStart({ id: "turn3", target: "chat:other", sessionId: "other", createdAt: t0 + 20_000 });
  recordCloseOpenTurns({ target: TARGET });
  assert.equal(rows().filter((r) => r.k === "t").length, 2, "只收 scope 内的 turn2");
  // 读口能读到刚写的
  const v = createStatsReader(statsDirOf(dir)).read("6h");
  assert.equal(v.totals.opus!.out, 160);
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log("stats-live.test ok");
