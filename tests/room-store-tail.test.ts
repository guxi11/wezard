// 账本落盘热点 (2026-11-30 性能审视 1.2 / 1.3): append 不再整份读回账本, boot 只 parse 一遍。
// 契约不变: 撕裂尾行丢弃 + 下一次 append 先补换行; 中段坏行 fail closed。
// 读字节数用 fs 的 CJS 对象打桩 + syncBuiltinESMExports, rooms.ts 的具名 import 是活绑定, 跟着变。
import assert from "node:assert/strict";
import fs, { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../daemon/rooms.js";
import type { MsgRow, RoomOp } from "../shared/room.js";

const dir = mkdtempSync(join(tmpdir(), "room-tail-"));
const A = "dm:a|b";
const open = (room: string): RoomOp => ({ op: "open", room, kind: "dm", at: 1, by: { kind: "wizard", id: "a" } } as RoomOp);
const msg = (room: string, seq: number, text: string): RoomOp => ({
  op: "msg", room, id: "m" + seq, seq, at: seq, author: { kind: "wizard", id: "a" }, kind: "say", text, wake: [],
} as unknown as MsgRow as RoomOp);

// ── 读字节计数 ──
let fileReads = 0;
let readBytes = 0;
const origRead = fs.readFileSync;
const origReadSync = fs.readSync;
const spy = (on: boolean): void => {
  (fs as { readFileSync: unknown }).readFileSync = on
    ? ((...a: Parameters<typeof origRead>) => { const r = origRead(...a); fileReads++; readBytes += r.length; return r; })
    : origRead;
  (fs as { readSync: unknown }).readSync = on
    ? ((...a: unknown[]) => { const n = (origReadSync as (...x: unknown[]) => number)(...a); readBytes += n; return n; })
    : origReadSync;
  syncBuiltinESMExports();
};

// ① 大账本: 先写出 ~1MB, 再开 store, append 时读进来的字节应是常数级 (不是整份)。
{
  const big = "x".repeat(2000);
  const lines = [open(A), ...Array.from({ length: 500 }, (_, i) => msg(A, i + 1, big))].map((o) => JSON.stringify(o)).join("\n") + "\n";
  writeFileSync(join(dir, encodeURIComponent(A) + ".jsonl"), lines);
  spy(true);
  fileReads = 0; readBytes = 0;
  const store = openRoomStore(dir);
  const bootReads = fileReads;
  assert.equal(bootReads, 1, "boot 每份账本只 readFileSync 一次 (绑定索引那一遍的 fold 直接进 cache)");
  fileReads = 0; readBytes = 0;
  const st = store.get(A)!;
  assert.equal(st.msgs.length, 500);
  assert.equal(fileReads, 0, "boot 之后第一次 get 不再 parse 第二遍");
  for (let i = 0; i < 20; i++) store.append(A, [msg(A, 501 + i, "hi")]);
  spy(false);
  assert.equal(fileReads, 0, "append 不整份读回账本");
  assert.ok(readBytes <= 20, "20 次 append 只读了末字节 (实际 " + readBytes + " 字节)");
  assert.equal(store.get(A)!.msgs.length, 520);
}

// ② 半行补换行: 进程死在写一半 → 下一次 append 先补 \n, 撕裂行留在自己那一行, 重放时丢掉。
{
  const B = "dm:c|d";
  const s1 = openRoomStore(dir);
  s1.ensure(B, { kind: "dm", at: 1, by: { kind: "wizard", id: "c" } } as never);
  s1.append(B, [msg(B, 1, "one")]);
  appendFileSync(s1.fileOf(B), '{"op":"msg","room":"dm:c|d","id":"torn');
  const s2 = openRoomStore(dir);
  assert.equal(s2.get(B)!.msgs.length, 1, "撕裂尾行在读时丢");
  s2.append(B, [msg(B, 2, "two")]);
  const raw = readFileSync(s2.fileOf(B), "utf8");
  assert.ok(raw.includes('"id":"torn\n{"op":"msg"'), "补了一个换行, 新行另起");
  assert.ok(raw.endsWith("\n"));
  // 注: 撕裂行此后夹在中段, 新进程重放会把它当中段坏行 fail closed —— 这是改前就有的行为 (parseJournal
  // 只丢末尾的坏行), 本测试不钉它, 只钉「补换行」这一步不变。
  const s3 = openRoomStore(dir);
  // 末字节是多字节字符 (中文) 时不误判。
  const C = "dm:e|f";
  s3.ensure(C, { kind: "dm", at: 1, by: { kind: "wizard", id: "e" } } as never);
  s3.append(C, [msg(C, 1, "中文结尾")]);
  appendFileSync(s3.fileOf(C), "中");
  s3.append(C, [msg(C, 2, "next")]);
  assert.ok(readFileSync(s3.fileOf(C), "utf8").includes("中\n{"), "多字节尾巴也补换行");
  // 干净尾巴不补。
  const before = readFileSync(s3.fileOf(A), "utf8");
  s3.append(A, [msg(A, 521, "clean")]);
  const after = readFileSync(s3.fileOf(A), "utf8");
  assert.equal(after.slice(before.length).startsWith("{"), true, "干净尾巴不多补空行");
}

console.log("room-store-tail: append 只读末字节, boot 只 parse 一遍, 半行补换行语义不变, rc=0");
