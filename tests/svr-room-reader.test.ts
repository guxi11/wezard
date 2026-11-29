// svr 账本读者: (mtime,size) 缓存 / 变了重读 / LRU 上限 / 归档列出与只读打开。
// 运行: npx tsx tests/svr-room-reader.test.ts
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { entryOf, gzFileOf, sha256, writeIndexSync } from "../daemon/room-archive.js";
import { DAEMON, applyOp, emptyRoom, type RoomOp } from "../shared/room.js";
import { createLedgerReader } from "../svr/room-reader.js";
import { H, W, uid } from "./room-fixture.js";

const base = mkdtempSync(join(tmpdir(), "svr-room-reader-"));
const dir = join(base, "rooms"), arc = join(base, "rooms-archive");
mkdirSync(dir); mkdirSync(arc);
const file = (id: string): string => join(dir, encodeURIComponent(id) + ".jsonl");
const ops = (id: string, n: number): RoomOp[] => [
  { op: "open", at: 1000, room: id, kind: "dm", by: DAEMON },
  { op: "join", at: 1001, room: id, who: W(uid(1)), ord: 0, via: "founder", by: DAEMON },
  { op: "join", at: 1002, room: id, who: H("U1"), ord: 1, via: "founder", by: DAEMON },
  ...Array.from({ length: n }, (_, i) => ({ op: "msg", id: `m${i}`, seq: i + 1, at: 2000 + i, room: id, author: H("U1"), kind: "say", text: "话" + i, wake: [], origin: "inbound" }) as unknown as RoomOp),
];
const lines = (xs: RoomOp[]): string => xs.map((o) => JSON.stringify(o)).join("\n") + "\n";
const write = (id: string, n: number): void => writeFileSync(file(id), lines(ops(id, n)));
const bump = (id: string, sec: number): void => { const t = new Date(Date.now() + sec * 1000); utimesSync(file(id), t, t); };

// 1. 没变 → 零重读; 返回同一份对象
write("dm:a", 2);
const r = createLedgerReader(dir);
const s1 = r.get("dm:a")!;
assert.equal(s1.msgs.length, 2);
assert.equal(r.stats().reads, 1);
assert.equal(r.get("dm:a"), s1, "未变: 同一份缓存");
r.get("dm:a"); r.get("dm:a");
assert.deepEqual([r.stats().reads, r.stats().hits], [1, 3]);

// 2. 追加 (size 变) → 重读, 看到新行
appendFileSync(file("dm:a"), lines(ops("dm:a", 3).slice(-1)));
assert.equal(r.get("dm:a")!.msgs.length, 3);   // 追加的 msg 序号 2 与既有重复 id 不影响计数: 折叠只管 apply
assert.equal(r.stats().reads, 2);

// 3. 只改 mtime (size 不变) 也算变
bump("dm:a", 60);
r.get("dm:a");
assert.equal(r.stats().reads, 3);

// 4. 撕裂尾行 / 中段坏行: 丢掉, 不整张消失; 相同输入相同输出 (与旧实现逐行 try/catch 一致)
writeFileSync(file("dm:torn"), lines(ops("dm:torn", 2)).slice(0, -1) + "\nnot json\n" + '{"op":"msg","id":"half');
assert.equal(r.get("dm:torn")!.msgs.length, 2);

// 5. 不存在 → undefined; ids 只列热集
assert.equal(r.get("dm:none"), undefined);
assert.deepEqual(r.ids().sort(), ["dm:a", "dm:torn"]);

// 6. 文件被删 → 不再吐旧缓存
unlinkSync(file("dm:torn"));
assert.equal(r.get("dm:torn"), undefined);

// 7. LRU: 条目上限, 且最近用过的留下
const lru = createLedgerReader(dir, undefined, { maxEntries: 3 });
["x1", "x2", "x3"].forEach((n) => write("dm:" + n, 1));
["x1", "x2", "x3"].forEach((n) => lru.get("dm:" + n));
lru.get("dm:x1");                                // x1 变成最新, x2 最旧
write("dm:x4", 1); lru.get("dm:x4");             // 挤掉 x2
assert.equal(lru.stats().entries, 3);
assert.equal(lru.stats().evictions, 1);
const before = lru.stats().reads;
lru.get("dm:x1"); lru.get("dm:x3"); lru.get("dm:x4");
assert.equal(lru.stats().reads, before, "x1/x3/x4 仍在缓存");
lru.get("dm:x2");
assert.equal(lru.stats().reads, before + 1, "x2 被淘汰, 需重读");

// 8. 字节上限; 单份超限也读得到
const big = createLedgerReader(dir, undefined, { maxBytes: 1 });
assert.equal(big.get("dm:a")!.msgs.length > 0, true);
big.get("dm:x1");
assert.equal(big.stats().entries, 1, "只留刚读的那份");

// 9. 归档: 列出轻状态、不载入; 打开时只读折出, 与原状态一致; 不动磁盘
const raw = Buffer.from(lines(ops("dm:cold", 4)));
const full = ops("dm:cold", 4).reduce(applyOp, emptyRoom("dm:cold"));
const ent = entryOf(full, { raw, gzSize: 0, sum: sha256(raw), mtimeMs: 5000, now: 9000 });
const gz = gzipSync(raw);
writeFileSync(gzFileOf(arc, "dm:cold"), gz);
writeIndexSync(arc, { version: 1, rooms: { "dm:cold": { ...ent, gzSize: gz.length } } });
const ar = createLedgerReader(dir, undefined, {});
assert.deepEqual(ar.archived!().map((s) => s.id), ["dm:cold"]);
assert.equal(ar.stats().entries, 0, "列出不载入");
assert.equal(ar.ids().includes("dm:cold"), false);
const opened = ar.get("dm:cold")!;
assert.equal(opened.msgs.length, 4);
assert.equal(ar.stats().gzReads, 1);
assert.equal(ar.get("dm:cold"), opened, "归档读结果也缓存");
assert.equal(ar.stats().gzReads, 1);

// 10. 原文件与 gz 并存 (归档提交到一半) → 原文件为准
writeFileSync(file("dm:cold"), lines(ops("dm:cold", 1)));
assert.equal(ar.get("dm:cold")!.msgs.length, 1);
unlinkSync(file("dm:cold"));

// 11. gz 被改坏 → 明确报错 (含「已归档」「daemon 恢复」), 不是 undefined
const sib = createLedgerReader(dir, undefined, {});
writeFileSync(gzFileOf(arc, "dm:cold"), gzipSync(Buffer.from("tampered\n")));
assert.throws(() => sib.get("dm:cold"), /已归档.*daemon 恢复/);
unlinkSync(gzFileOf(arc, "dm:cold"));
assert.throws(() => createLedgerReader(dir).get("dm:cold"), /已归档.*daemon 恢复/);

// 12. 索引更新后列表跟着变 (被恢复 = 索引里没了)
writeIndexSync(arc, { version: 1, rooms: {} });
assert.deepEqual(ar.archived!(), []);

// 13. 没有归档目录 → 一切照旧
assert.deepEqual(createLedgerReader(dir, undefined, { archiveDir: join(base, "nope") }).archived!(), []);

rmSync(base, { recursive: true, force: true });
console.log("svr-room-reader: ok");
