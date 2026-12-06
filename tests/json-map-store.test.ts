// 单元测试: shared/json-map-store.ts 的同值不落盘与膨胀回调 — 运行: npx tsx tests/json-map-store.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadJsonMap } from "../shared/json-map-store.js";

let passed = 0;
let failed = 0;
const t = (name: string, fn: () => void): void => {
  try {
    fn();
    passed++;
    console.log(`ok    ${name}`);
  } catch (e) {
    failed++;
    console.error(`FAIL  ${name}: ${(e as Error).message}`);
  }
};

const dir = mkdtempSync(join(tmpdir(), "wezard-json-map-"));
const file = join(dir, "map.json");
const mtime = (): bigint => statSync(file, { bigint: true }).mtimeNs;
// 文件系统的 mtime 粒度可能粗到几 ms, 紧挨着的两次写会得到同一个 mtime —— 先把 mtime 拨回 1970, 之后「变了 = 重写过」才成立。
const backdate = (f: string): void => utimesSync(f, 1, 1);

try {
  t("同值 set / merge 不落盘", () => {
    let writes = 0;
    const db = loadJsonMap<{ n: number }>(file, undefined, { warnBytes: 0, onLarge: () => { writes++; } });
    db.set("a", { n: 1 });
    assert.equal(writes, 1);
    backdate(file);
    const at = mtime();
    const text = readFileSync(file, "utf8");
    db.set("a", { n: 1 });
    db.set("a", { n: 1 });
    db.merge({ a: { n: 1 } });
    assert.equal(writes, 1, "同值写入不该再落盘");
    assert.equal(mtime(), at, "mtime 不该变");
    assert.equal(readFileSync(file, "utf8"), text);
  });

  t("merge 只写真正变了的那几行, 全同则整次不写", () => {
    const db = loadJsonMap<{ n: number }>(file, undefined, { warnBytes: 0, onLarge: () => undefined });
    db.merge({ a: { n: 1 }, b: { n: 2 } });
    backdate(file);
    const at = mtime();
    db.merge({ a: { n: 1 }, b: { n: 2 } });
    assert.equal(mtime(), at);
    db.merge({ a: { n: 1 }, b: { n: 3 } });
    assert.notEqual(mtime(), at);
    assert.deepStrictEqual(JSON.parse(readFileSync(file, "utf8")), { a: { n: 1 }, b: { n: 3 } });
  });

  t("超过 warnBytes 才回调 onLarge", () => {
    const seen: number[] = [];
    const small = loadJsonMap<{ s: string }>(join(dir, "small.json"), undefined, { warnBytes: 1024, onLarge: (b) => seen.push(b) });
    small.set("a", { s: "x" });
    assert.deepStrictEqual(seen, []);
    const big = loadJsonMap<{ s: string }>(join(dir, "big.json"), undefined, { warnBytes: 16, onLarge: (b) => seen.push(b) });
    big.set("a", { s: "y".repeat(64) });
    assert.equal(seen.length, 1);
    assert.ok(seen[0]! > 16);
  });

  t("strict 库同值也不重写", () => {
    const f = join(dir, "strict.json");
    const db = loadJsonMap<{ n: number }>(f, undefined, { strict: true });
    db.set("k", { n: 1 });
    backdate(f);
    const at = statSync(f, { bigint: true }).mtimeNs;
    db.set("k", { n: 1 });
    assert.equal(statSync(f, { bigint: true }).mtimeNs, at);
  });

  // 回归 (2026-12-06): restoreFromStore 拿 store.get() 的同一对象原地改再 set, 值比较看到
  // 的是同一个引用、永远相等, 「值不变不落盘」去重把这次修改静默吞掉 —— 镜像绑定文件因此
  // 一直停在幽灵 sid 上。锁住语义: 原地改同一对象 + set 必须落盘。
  t("原地改同一对象 + set 必须落盘", () => {
    const f = join(dir, "aliased.json");
    const db = loadJsonMap<{ a: number; b?: number }>(f);
    db.set("k", { a: 1 });
    const live = db.get("k")!;
    live.a = 2;
    db.set("k", live);
    assert.deepEqual(JSON.parse(readFileSync(f, "utf8")).k, { a: 2 }, "同引用改了再 set, 落盘必须是新值");
    assert.deepEqual(loadJsonMap<{ a: number }>(f).get("k"), { a: 2 });
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
