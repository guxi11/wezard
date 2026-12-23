// 统计聚合 (shared/stats.ts) 与盘上读口 (shared/stats-store.ts) 的断言。
// 运行: npx tsx tests/stats.test.ts
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGG_STEP, DUR_SPEC, PAR_BUCKETS, PAR_STEP, TPS_SPEC, buildParCoarse, buildParFine, buildView, parBucketOk, createCallTracker, dedupeRows, foldRows, histAdd, histCount, histMerge, histQuantile, mergeBuckets, parseStatLines,
  type CallRow, type StatRow, type TurnRow, type TxLine,
} from "../shared/stats.js";
import { appendStat, createStatsReader, dayBuckets, dayOf, pruneStats } from "../shared/stats-store.js";

const T0 = Date.parse("2026-12-01T00:00:00Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const call = (o: Partial<CallRow> & { id: string; t: number }): CallRow => ({ k: "c", m: "opus", d: 5000, f: 1000, i: 10, o: 100, cr: 1000, cw: 0, ...o });
const turn = (s: number, e: number): TurnRow => ({ k: "t", s, e });

// ── 直方图: 可相加, 分位数误差远小于一箱 ──────────────────────────
{
  const vals = Array.from({ length: 1000 }, (_, i) => 200 + i * 20); // 0.2s ~ 20.2s 均匀
  const a = vals.slice(0, 500).reduce((h, v) => histAdd(h, v, DUR_SPEC), {});
  const b = vals.slice(500).reduce((h, v) => histAdd(h, v, DUR_SPEC), {});
  const whole = vals.reduce((h, v) => histAdd(h, v, DUR_SPEC), {});
  assert.deepEqual(histMerge(a, b), whole, "直方图合并 = 整体直方图 (所以 5 分钟桶能无损并成更粗的桶)");
  assert.equal(histCount(whole), 1000);
  const exact = (q: number): number => vals[Math.floor(q * 999)]!;
  for (const q of [0.5, 0.9, 0.99]) {
    const est = histQuantile(whole, q, DUR_SPEC)!;
    assert.ok(Math.abs(est - exact(q)) / exact(q) < 0.08, `p${q * 100} 误差 <8%: ${est} vs ${exact(q)}`);
  }
  assert.equal(histQuantile({}, 0.5, DUR_SPEC), undefined, "空直方图没有分位数");
  const x = { "3": 1 };
  assert.deepEqual(histMerge(x, { "3": 2, "5": 1 }), { "3": 3, "5": 1 });
  assert.deepEqual(x, { "3": 1 }, "合并不改入参");
  assert.deepEqual(histAdd({}, 0.001, TPS_SPEC), { "0": 1 }, "低于下限落首箱, 不丢");
}

// ── 调用拼装: 起点 = 上一条 user 行, 终点 = 同一 message.id 的最后一行 ──────
{
  const L = (type: string, at: number, id?: string, out = 0): TxLine => ({
    type, timestamp: iso(at),
    ...(id ? { message: { id, model: "opus", usage: { input_tokens: 5, output_tokens: out, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 } } } : {}),
  });
  const tr = createCallTracker({ s: "abc12345" });
  const got = [
    L("user", T0), L("assistant", T0 + 3000, "m1", 50), L("assistant", T0 + 3500, "m1", 50),
    // user 行 (tool_result) 夹在同一 message.id 之间: 不收口它, 只推进「最近 user 行」
    L("user", T0 + 3600), L("assistant", T0 + 4000, "m1", 50),
    L("assistant", T0 + 9000, "m2", 80),
  ].flatMap((l) => tr.push(l)).concat(tr.flush());
  assert.equal(got.length, 2, "两个 message.id → 两次调用");
  assert.deepEqual([got[0]!.d, got[0]!.f, got[0]!.o, got[0]!.t], [4000, 3000, 50, T0 + 4000], "m1: 起点 T0, 终点最后一行, 首块 3s; usage 只入账一次");
  assert.equal(got[0]!.i, 5, "input 口径: 原生 input_tokens 小于 cr+cw 时原样保留");
  assert.deepEqual([got[1]!.d, got[1]!.f], [5400, 5400], "m2 的起点是夹在中间的那条 user 行 (T0+3600)");
  assert.equal(got[0]!.s, "abc12345");
  // 网关口径: input_tokens 已含两档缓存 → 反推 fresh
  const gw = createCallTracker();
  const g = [{ type: "assistant", timestamp: iso(T0), message: { id: "g", model: "x", usage: { input_tokens: 1107, output_tokens: 1, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100 } } } as TxLine].flatMap((l) => gw.push(l)).concat(gw.flush());
  assert.equal(g[0]!.i, 7, "网关 input = 总和 → 反推 fresh = 7");
  assert.equal(g[0]!.d, undefined, "没有上一条 user 行 = 拿不到耗时, 只计 token");
  // sidechain / 无 id / 坏时间戳不参与
  const skip = createCallTracker();
  const junk = [
    { type: "assistant", isSidechain: true, timestamp: iso(T0), message: { id: "s", usage: {} } },
    { type: "assistant", timestamp: "nope", message: { id: "n", usage: {} } },
    { type: "assistant", timestamp: iso(T0), message: { usage: {} } },
  ] as TxLine[];
  assert.equal(junk.flatMap((l) => skip.push(l)).concat(skip.flush()).length, 0);
}

// ── 坏行跳过 / 去重 (clone 带着父会话的历史; 回填与实时可能撞同一条) ───────────
{
  const text = [JSON.stringify(call({ id: "a", t: T0 })), "{半截", JSON.stringify({ k: "c", t: "x" }), JSON.stringify({ k: "z" }), "", JSON.stringify(turn(T0, T0 + 1000)), JSON.stringify({ k: "t", s: 5, e: 1 })].join("\n");
  assert.deepEqual(parseStatLines(text).map((r) => r.k), ["c", "t"], "坏行 / 形状不对 / e<s 的轮都跳过");
  const rows: StatRow[] = [call({ id: "a", t: T0 }), call({ id: "a", t: T0 + 1 }), call({ id: "b", t: T0 }), turn(1, 2), turn(1, 2), turn(1, 3)];
  assert.equal(dedupeRows(rows).length, 4, "c 按 message.id, t 按 (s,e)");
}

// ── 折桶 + 视图: 用量 / 延迟 / tok/s / 跨桶的轮 ─────────────────────────
{
  const rows: StatRow[] = [
    call({ id: "1", t: T0 + 60_000, o: 1000, d: 10_000 }),               // 100 tok/s
    call({ id: "2", t: T0 + 120_000, o: 299, d: 2000 }),                  // 输出 <300: 不进 tok/s, 进耗时
    call({ id: "3", t: T0 + AGG_STEP + 1, m: "sonnet", o: 500, d: 5000 }),
    call({ id: "4", t: T0 + AGG_STEP + 2, m: "<synthetic>", o: 0, d: 3000 }),
    call({ id: "5", t: T0 + 30_000, d: undefined, f: undefined, o: 7 }),  // 没起点: 只计 token
    // 一个轮跨三个桶: [T0+4min, T0+11min) → 桶0: 1min, 桶1: 5min, 桶2: 1min
    turn(T0 + 4 * 60_000, T0 + 11 * 60_000),
    turn(T0 + 6 * 60_000, T0 + 8 * 60_000),
  ];
  const b = foldRows(rows, T0, T0 + 86_400_000);
  const k0 = String(T0 / AGG_STEP);
  assert.equal(b[k0]!.m.opus!.n, 3, "同桶同模型的调用合在一起");
  assert.equal(b[k0]!.m.opus!.o, 1306, "输出 token 求和 (含没起点的那条)");
  assert.equal(histCount(b[k0]!.m.opus!.dh), 2, "没起点的不进耗时直方图");
  assert.equal(histCount(b[k0]!.m.opus!.th), 1, "输出 <300 的不进 tok/s");
  assert.equal(b[k0]!.pm, 60_000, "跨桶的轮: 第一个桶只算落在里面的 1 分钟");
  assert.equal(b[String(T0 / AGG_STEP + 1)]!.pm, 5 * 60_000 + 2 * 60_000, "中间桶: 5 分钟 + 第二个轮的 2 分钟 = 7 轮·分");
  assert.equal(b[String(T0 / AGG_STEP + 1)]!.px, 2, "峰值并行 2");
  assert.equal(b[String(T0 / AGG_STEP + 2)]!.pm, 60_000, "最后一个桶 1 分钟");
  // 午夜截断: 轮只记落在这一天里的部分
  const cut = foldRows([turn(T0 - 60_000, T0 + 60_000)], T0, T0 + 86_400_000);
  assert.equal(cut[k0]!.pm, 60_000, "跨午夜的轮按天截断");

  // 并行 = 不同会话数: 同一会话 (x 相同) 重叠的两个轮只算 1; 不同会话照加; 无 x 的老行各算各的 (旧口径)
  const sess = (x: string, s: number, e: number): TurnRow => ({ k: "t", s, e, x });
  const par = foldRows([sess("aaaaaaaa", T0, T0 + 4 * 60_000), sess("aaaaaaaa", T0 + 60_000, T0 + 3 * 60_000), sess("bbbbbbbb", T0 + 2 * 60_000, T0 + 3 * 60_000)], T0, T0 + 86_400_000)[String(T0 / AGG_STEP)]!;
  assert.equal(par.px, 2, "同一会话两个重叠轮只算 1, 加上另一会话 = 峰值 2 (不是 3)");
  assert.equal(par.pd["1"], 3 * 60_000, "只有 a 在跑: [0,2) + [3,4) 共 3 分钟 (a 的重叠段仍是 1)");
  assert.equal(par.pd["2"], 60_000, "a 与 b 同时: [2,3) 1 分钟");
  assert.equal(foldRows([turn(T0, T0 + 120_000), turn(T0 + 60_000, T0 + 180_000)], T0, T0 + 86_400_000)[String(T0 / AGG_STEP)]!.px, 2, "老行 (没有 x) 降级到旧口径: 重叠的两行算 2");
  const shadow = foldRows([sess("aaaaaaaa", T0, T0 + 120_000), turn(T0 + 3_000, T0 + 121_000)], T0, T0 + 86_400_000)[String(T0 / AGG_STEP)]!;
  assert.equal(shadow.px, 1, "没有 x 的老实时行被同一轮的回填行盖住过半 → 当影子丢掉, 不算成并行 2");
  assert.equal(dedupeRows([sess("aaaaaaaa", 1, 2), sess("bbbbbbbb", 1, 2)]).length, 2, "同 (s,e) 不同会话的轮不互相去重");

  const v = buildView(b, "6h", T0 + 6 * 3600_000);
  assert.equal(v.n, 72, "6h / 5 分钟 = 72 格");
  assert.equal(v.from, T0 + 6 * 3600_000 - 72 * AGG_STEP);
  assert.deepEqual(v.models, ["opus", "sonnet"], "按调用数排序, <synthetic> 不进模型列表");
  assert.equal(v.totals.opus!.calls, 3);
  assert.equal(v.totals.opus!.out, 1306);
  assert.equal(v.totals.sonnet!.out, 500);
  assert.equal(v.totals.opus!.hit, Math.round((3000 / (30 + 3000)) * 1000) / 1000, "缓存命中 = cr / (in + cr + cw)");
  assert.ok(Math.abs(v.totals.opus!.tps50! - 100) / 100 < 0.1, `tok/s p50 ≈ 100: ${v.totals.opus!.tps50}`);
  assert.equal(v.synthetic.reduce((a, x) => a + x, 0), 1, "<synthetic> 单独计数");
  const i1 = Math.floor((T0 + AGG_STEP - v.from) / v.step);
  assert.equal(v.series.sonnet!.out[i1], 500, "series 对齐到格");
  assert.equal(v.par.max[i1], 2);
  assert.equal(v.par.avg[i1], 1.4, "平均并行 = 轮·毫秒 / 步长 (7 轮·分 / 5 分)");
  assert.equal(v.par.dist["2"], 2 * 60_000, "并行数分布: 并行 2 持续 2 分钟");
  assert.equal(v.par.dist["1"], 5 * 60_000, "并行 1 持续: 1 + (5-2) + 1 分钟");
  // 合并无损: 把 5 分钟桶并成 30 分钟再读, 合计不变
  const v30 = buildView(b, "7d", T0 + 86_400_000);
  assert.equal(v30.totals.opus!.out, 1306);
  assert.equal(v30.step, 30 * 60_000);
  // mergeBuckets 是纯的: 不改入参
  const snap = JSON.stringify(b);
  mergeBuckets(b, b);
  assert.equal(JSON.stringify(b), snap, "mergeBuckets 不改入参");
}

// ── 模型太多: 前 6 个单列, 其余并进 other ─────────────────────────────
{
  const rows = Array.from({ length: 9 }, (_, i) => call({ id: "m" + i, t: T0 + 1000 + i, m: "model-" + i }));
  const v = buildView(foldRows(rows, T0, T0 + 86_400_000), "24h", T0 + 3600_000);
  assert.equal(v.models.length, 7);
  assert.equal(v.models.at(-1), "other");
  assert.equal(v.totals.other!.calls, 3);
}

// ── 盘上: 追加 → 读口 (含去重 / 回填文件 / 过去日子的 agg 缓存 / 过期清理) ──────
{
  const dir = mkdtempSync(join(tmpdir(), "stats-"));
  const now = Date.parse("2026-12-05T12:00:00Z");
  try {
    assert.ok(appendStat(dir, call({ id: "live1", t: now - 3600_000, o: 300 })));
    assert.ok(appendStat(dir, turn(now - 3700_000, now - 3500_000)));
    // 回填文件与实时撞同一条 (live1): 读侧按 message.id 去重
    writeFileSync(join(dir, dayOf(now - 3600_000) + ".bf.jsonl"), [call({ id: "live1", t: now - 3600_000, o: 300 }), call({ id: "bf1", t: now - 7200_000, o: 200 })].map((r) => JSON.stringify(r)).join("\n") + "\n");
    // 过去的一天: 一条调用 + 一行损坏的尾行
    const past = Date.parse("2026-12-03T10:00:00Z");
    appendStat(dir, call({ id: "past1", t: past, o: 50 }));
    appendFileSync(join(dir, "2026-12-03.jsonl"), "{半截");
    const reader = createStatsReader(dir, { now: () => now });
    const v = reader.read("24h");
    assert.equal(v.totals.opus!.calls, 2, "live1 只算一次 + bf1");
    assert.equal(v.totals.opus!.out, 500);
    const v7 = reader.read("7d");
    assert.equal(v7.totals.opus!.calls, 3, "7d 窗口含过去的那一天");
    assert.ok(existsSync(join(dir, "2026-12-03.agg.json")), "过去的日子落了 agg");
    // agg 缓存按源文件签名失效: 往过去的日子补一行 (尾行是半截, 先补个换行), 重算
    appendFileSync(join(dir, "2026-12-03.jsonl"), "\n");
    appendStat(dir, call({ id: "past2", t: past + 1000, o: 70 }));
    assert.equal(dayBuckets(dir, "2026-12-03", now)[String(Math.floor(past / AGG_STEP))]!.m.opus!.n, 2, "源文件变了, agg 重算");
    // 原始日文件超过保留期被删后, agg 仍是读得到的唯一留存
    const old = Date.parse("2026-10-01T10:00:00Z");
    appendStat(dir, call({ id: "old1", t: old, o: 9 }));
    assert.equal(pruneStats(dir, now, 30), 1, "过期原始文件删掉 1 个");
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("2026-10-01")), ["2026-10-01.agg.json"], "只剩 agg");
    assert.equal(Object.values(dayBuckets(dir, "2026-10-01", now))[0]!.m.opus!.o, 9);
    // 目录不存在: 读口给空视图, 不抛
    assert.equal(createStatsReader(join(dir, "nope"), { now: () => now }).read("24h").models.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ── 并行图的桶宽: 不得大于所选窗口的跨度; 细桶读原始行, 粗桶并 5 分钟桶 ─────────────
{
  const ok = (w: Parameters<typeof parBucketOk>[1]): string[] => PAR_BUCKETS.filter((b) => parBucketOk(b, w));
  assert.deepEqual(ok("6h"), ["live", "1m", "30m", "1h", "3h", "6h"], "6h 窗: 24h 桶比窗口还宽, 不给");
  assert.deepEqual(ok("24h"), ["1m", "30m", "1h", "3h", "6h", "24h"], "24h 窗: 实时 (5760 格) 不给");
  assert.deepEqual(ok("7d"), ["30m", "1h", "3h", "6h", "24h"], "7d / 30d 窗: 细于 5 分钟要原始行, 不给");
  assert.deepEqual(ok("30d"), ok("7d"));
  assert.ok(PAR_BUCKETS.every((b) => PAR_STEP[b] > 0));

  const t0 = Date.parse("2026-12-10T10:00:00Z");
  const sess = (x: string, s: number, e: number): TurnRow => ({ k: "t", s, e, x });
  // 两个会话重叠 10:10~10:20, 各自一轮; 另有一个 10:40~10:50
  const rows: StatRow[] = [sess("a", t0 + 5 * 60_000, t0 + 20 * 60_000), sess("b", t0 + 10 * 60_000, t0 + 25 * 60_000), sess("c", t0 + 40 * 60_000, t0 + 50 * 60_000),
    { k: "s", t: t0 + 12 * 60_000, wk: 2, pk: 0, id: 0, cd: 0, ow: 1, mem: 900 }, { k: "s", t: t0 + 13 * 60_000, wk: 2, pk: 1, id: 0, cd: 0, ow: 0, mem: 700 }];
  const now = t0 + 60 * 60_000;
  // 1 分一格: 10:12 / 10:13 两个会话同时在跑
  const hour = buildParFine(rows, "1m", t0, now, now);
  assert.equal(hour.step, 60_000);
  assert.equal(hour.n, 60);
  assert.equal(hour.max[12], 2, "10:12 两个会话同时在跑");
  assert.equal(hour.max[30], 0, "10:30 没人在跑");
  assert.equal(hour.avg[12], 2);
  assert.equal(hour.states.wk[12], 2);
  assert.equal(hour.states.ow[12], 1);
  assert.equal(hour.states.wk[30], null, "没采样的格 = null, 不是 0");
  assert.equal(hour.dist["2"], 10 * 60_000, "并行 2 个的时长 = 10:10~10:20 共 10 分钟");
  // 实时 (15s): 采样每 60s 一次, 格内沿用最近一次采样 (两个节拍内有效, 之后 null)
  const live = buildParFine(rows, "live", t0, t0 + 3600_000, now);
  assert.equal(live.step, 15_000);
  assert.equal(live.states.wk[(13 * 60 + 30) / 15], 2, "10:13:30 沿用 10:13 那次采样");
  assert.equal(live.states.wk[(20 * 60) / 15], null, "10:20 距最近采样 > 两个节拍 → 没有");
  assert.equal(live.max[(12 * 60) / 15], 2);
  // 粗桶: 并 5 分钟桶, 1h 一格 = 一个桶, 与细桶同一份数据同口径
  const b5 = foldRows(rows, t0, t0 + 3600_000);
  const coarse = buildParCoarse(b5, "1h", t0, t0 + 3600_000, now);
  assert.equal(coarse.n, 1);
  assert.equal(coarse.max[0], 2);
  assert.equal(coarse.avg[0], Math.round((40 / 60) * 100) / 100, "时间加权平均 = 轮·分 / 60");
  assert.equal(coarse.states.wk[0], 2);
  assert.equal(coarse.states.mem[0], 800, "内存取格内采样平均");
  // 最后一格只走了一部分: 平均按已过去的时间除, 不被整格稀释
  const part = buildParCoarse(b5, "1h", t0, t0 + 3600_000, t0 + 30 * 60_000);
  assert.ok(part.avg[0]! > coarse.avg[0]!, "now 在格中间时按已过去的 30 分钟除");
  // 读口: 不合窗口的桶宽 = undefined; 合的有 n / step; 粗桶多留一格, 窗口头上的数据不被削掉
  const dir = mkdtempSync(join(tmpdir(), "stats-par-"));
  try {
    rows.forEach((r) => appendStat(dir, r));
    const reader = createStatsReader(dir, { now: () => now });
    assert.equal(reader.parallel!("6h", "24h"), undefined);
    assert.equal(reader.parallel!("7d", "1m"), undefined);
    const p1 = reader.parallel!("6h", "1h")!;
    assert.equal(p1.step, 3600_000);
    assert.equal(p1.n, 7, "6h / 1h = 6 格 + 对齐多留 1 格");
    assert.equal(Math.max(...p1.max), 2);
    const pl = reader.parallel!("6h", "live")!;
    assert.equal(pl.n, 1440, "6h / 15s");
    assert.equal(Math.max(...pl.max), 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

console.log("stats.test ok");
