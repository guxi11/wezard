// 日志按大小轮转: 不丢行、不断流、只留 keep 份; 启动时已超限先轮出去; rename 失败不丢日志。
// 运行: npx tsx tests/log-rotate.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRotatingSink, makeLogger, rotateFiles } from "../shared/log.js";

const base = mkdtempSync(join(tmpdir(), "log-rotate-"));
const lines = (f: string): string[] => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : []);
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 150));

// 1. rotateFiles: 依次后移, 最老的被覆盖
{
  const f = join(base, "a.log");
  writeFileSync(f, "cur"); writeFileSync(f + ".1", "one"); writeFileSync(f + ".2", "two");
  rotateFiles(f, 2);
  assert.equal(readFileSync(f + ".1", "utf8"), "cur");
  assert.equal(readFileSync(f + ".2", "utf8"), "one", "旧 .2 被覆盖");
  assert.equal(existsSync(f), false);
  assert.equal(existsSync(f + ".3"), false);
}

// 2. 连续写: 全部行都在 (当前 + .1 + .2), 不超过 keep 份, 每份不远超上限, 行序在文件间连续
{
  const f = join(base, "b.log");
  const sink = createRotatingSink(f, { maxBytes: 1000, keep: 100 });   // keep 够大: 全部留下, 便于对账
  const N = 500;
  for (let i = 0; i < N; i++) sink.write(JSON.stringify({ i, pad: "p".repeat(30) }) + "\n");
  sink.end(); await flush();
  const files = [f]; for (let k = 1; existsSync(f + "." + k); k++) files.push(f + "." + k);
  assert.ok(files.length > 3, "确实轮转了多次 " + files.length);
  const all = files.reverse().flatMap(lines).map((l) => (JSON.parse(l) as { i: number }).i);
  assert.deepEqual(all, Array.from({ length: N }, (_, i) => i), "一行不丢、顺序不乱");
  files.forEach((p) => assert.ok(readFileSync(p).length < 1000 + 100, "单份不会远超上限"));
}

// 3. keep=2: 只剩 3 个文件
{
  const f = join(base, "c.log");
  const sink = createRotatingSink(f, { maxBytes: 500, keep: 2 });
  for (let i = 0; i < 300; i++) sink.write("x".repeat(50) + "\n");
  sink.end(); await flush();
  assert.ok(existsSync(f) && existsSync(f + ".1") && existsSync(f + ".2"));
  assert.equal(existsSync(f + ".3"), false);
}

// 4. 启动时已经超限 (升级前留下的大文件): 先轮出去, 新文件从空开始
{
  const f = join(base, "d.log");
  writeFileSync(f, "old\n".repeat(400));
  const sink = createRotatingSink(f, { maxBytes: 1000, keep: 2 });
  sink.write("fresh\n"); sink.end(); await flush();
  assert.equal(lines(f).join(","), "fresh");
  assert.equal(lines(f + ".1").length, 400);
}

// 5. maxBytes=0: 不轮转
{
  const f = join(base, "e.log");
  const sink = createRotatingSink(f, { maxBytes: 0, keep: 2 });
  for (let i = 0; i < 200; i++) sink.write("y".repeat(100) + "\n");
  sink.end(); await flush();
  assert.equal(existsSync(f + ".1"), false);
  assert.equal(lines(f).length, 200);
}

// 6. rename 失败 (.1 被一个非空目录占着): 继续写旧文件, 一行不丢
{
  const f = join(base, "g.log");
  mkdirSync(f + ".1"); writeFileSync(join(f + ".1", "keep"), "x");
  const err = console.error; console.error = () => {};
  const sink = createRotatingSink(f, { maxBytes: 300, keep: 1 });
  for (let i = 0; i < 100; i++) sink.write("z".repeat(20) + "\n");
  sink.end(); await flush();
  console.error = err;
  assert.equal(lines(f).length, 100, "轮转失败时日志留在原文件里");
}

// 7. 经 pino: 真实 logger 轮转后继续有行, 且总行数对得上
{
  const f = join(base, "h.log");
  const log = makeLogger({ logFile: f, logLevel: "info", name: "t", rotate: { maxBytes: 2000, keep: 50 } });
  for (let i = 0; i < 100; i++) log.info({ i }, "hello " + "w".repeat(40));
  await flush();
  const files = [f]; for (let k = 1; existsSync(f + "." + k); k++) files.push(f + "." + k);
  assert.ok(files.length >= 2);
  const total = files.flatMap(lines).length;
  assert.equal(total, 100);
  assert.ok(lines(f).length > 0, "当前文件在继续写 (没断流)");
}

rmSync(base, { recursive: true, force: true });
console.log("log-rotate ok");
