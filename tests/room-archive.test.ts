// 冷 room 归档 (契约 §1a): 条件判定 / 原子性 / 崩溃自愈 / 恢复透明 / 绑定 room 不归档 / 有 duty 或未读不归档。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { gzFileOf, healArchive, restoreTmpOf } from "../daemon/room-archive.js";
import { openRoomStore, RoomBroken, type RoomStore } from "../daemon/rooms.js";
import { DAEMON, dmRoomId, judge, msgIdOf, roomHash, type Draft, type Who } from "../shared/room.js";
import { buildRoomFacts } from "../shared/room-view.js";

const W = (id: string): Who => ({ kind: "wizard", id });
const uid = (n: number): string => "w" + n.toString(16).padStart(12, "0");
const DAY = 86_400_000;
const IDLE = 30 * DAY;
const OLD = Date.now() - 40 * DAY;

const fresh = (): { root: string; rooms: string; arc: string; open: () => RoomStore } => {
  const root = mkdtempSync(join(tmpdir(), "room-arc-"));
  const rooms = join(root, "rooms"), arc = join(root, "rooms-archive");
  return { root, rooms, arc, open: () => openRoomStore(rooms, { archiveDir: arc, log: () => {} }) };
};

/** 建一个两人 / 多人 room (成员都已入座), 行时间戳落在 t0 附近。 */
const mk = (st: RoomStore, id: string, members: Who[], t0 = OLD): void => {
  st.ensure(id, { at: t0, kind: id.startsWith("dm:") ? "dm" : id.startsWith("adhoc:") ? "adhoc" : "wecom-group", by: members[0] ?? DAEMON });
  st.append(id, members.map((who, i) => ({ op: "join" as const, at: t0, room: id, who, ord: i + 1, via: "founder" as const, by: who })));
};
const put = (st: RoomStore, id: string, d: Partial<Draft> & { author: Who }, at = OLD + 1000): string => {
  const v = judge(st.get(id)!, { kind: "say", text: "x", origin: "tool", ...d } as Draft, { now: at });
  if (!v.ok) throw new Error("judge rejected: " + v.reason);
  st.append(id, [v.row]);
  return v.row.id;
};
/** 每个成员读到最新 (清未读)。 */
const readAll = (st: RoomStore, id: string, at = OLD + 2000): void => {
  const s = st.get(id)!;
  st.append(id, [...s.members.values()].map((m) => ({ op: "seen" as const, at, room: id, who: m.who, seq: s.seq })));
};
const age = (st: RoomStore, id: string, at = OLD): void => utimesSync(st.fileOf(id), at / 1000, at / 1000);

const A = uid(1), B = uid(2), C = uid(3);
const dm = dmRoomId(A, B);

// ① 条件判定
{
  const e = fresh();
  const st = e.open();
  // 可归档: dm, 一问一答关账, 都读过, 40 天没写。
  mk(st, dm, [W(A), W(B)]);
  const ask = put(st, dm, { author: W(A), kind: "ask", to: [W(B)], text: "q" });
  put(st, dm, { author: W(B), kind: "reply", re: [ask], status: "done", text: "a" }, OLD + 1500);
  readAll(st, dm); age(st, dm);
  // 绑定 room (企微群): 同样冷, 一律不归档。
  const grp = "chat:wrTESTgroup";
  mk(st, grp, [W(A)]); put(st, grp, { author: W(A), text: "hi" }); readAll(st, grp); age(st, grp);
  // 有开着的 duty。
  const dmAC = dmRoomId(A, C);
  mk(st, dmAC, [W(A), W(C)]); put(st, dmAC, { author: W(A), kind: "ask", to: [W(C)], text: "q" }); readAll(st, dmAC); age(st, dmAC);
  // 有未读 (C 的游标之后有点了它的行)。
  const dmBC = dmRoomId(B, C);
  mk(st, dmBC, [W(B), W(C)]); put(st, dmBC, { author: W(B), kind: "say", to: [W(C)], text: "fyi" }); age(st, dmBC);
  assert.ok(st.get(dmBC)!.msgs.at(-1)!.wake.includes(C), "fixture: say 点名 = 唤醒 C");
  // 最近写过 (mtime 新)。
  const adhocNew = "adhoc:0000beef";
  mk(st, adhocNew, [W(A), W(B), W(C)]); put(st, adhocNew, { author: W(A), text: "x" }); readAll(st, adhocNew);
  const cands = st.archiveCandidates({ idleMs: IDLE }).map((c) => c.id);
  assert.deepEqual(cands, [dm], "只有 dm 那一个可归档: 绑定 / 有 duty / 有未读 / 新写的都不归");
  assert.deepEqual(st.archiveCandidates({ idleMs: 0 }), [], "idleDays=0 = 关");
  // 没给 archiveDir = 关。
  assert.deepEqual(openRoomStore(e.rooms).archiveCandidates({ idleMs: IDLE }), []);
}

// ② 归档 + 恢复透明 + idle 计时重置
{
  const e = fresh();
  const st = e.open();
  mk(st, dm, [W(A), W(B)]);
  const ask = put(st, dm, { author: W(A), kind: "ask", to: [W(B)], text: "q" });
  put(st, dm, { author: W(B), kind: "reply", re: [ask], status: "done", text: "a".repeat(500) }, OLD + 1500);
  readAll(st, dm); age(st, dm);
  const before = readFileSync(st.fileOf(dm));
  const msgsBefore = st.get(dm)!.msgs.length;
  const r = await st.archive(dm, { idleMs: IDLE });
  assert.ok(r.ok, "归档成功: " + JSON.stringify(r));
  assert.ok(!existsSync(st.fileOf(dm)), "原文件挪走");
  assert.ok(existsSync(gzFileOf(e.arc, dm)), "gz 在");
  assert.ok(!st.ids().includes(dm), "不在 ids() (唤醒泵 / 看门狗不扫它)");
  const idx = JSON.parse(readFileSync(join(e.arc, "index.json"), "utf8"));
  const ent = idx.rooms[dm];
  assert.equal(ent.lines, before.toString().split("\n").filter((l: string) => l.trim()).length, "索引记行数");
  assert.equal(ent.size, before.length, "索引记原大小");
  assert.deepEqual(ent.members.map((m: { who: Who }) => m.who.id).sort(), [A, B].sort(), "索引记成员 uid");
  assert.ok(ent.lastWriteAt && ent.archivedAt && ent.sha256, "索引记最后写入 / 归档时间 / 校验和");
  // 新进程: boot 不载入它, 但 hash / 消息 id 反查仍找得到。
  const st2 = e.open();
  assert.ok(!st2.ids().includes(dm));
  assert.equal(st2.archived().size, 1);
  assert.equal(st2.roomOfMsg(ask), dm, "消息 id 反查到归档 room");
  assert.equal(st2.roomByHash(roomHash(dm)), dm, "#hash 反查到归档 room");
  // 列表: 轻状态成快照, 带 archived 标记。
  const facts = buildRoomFacts([], { nameOf: (w) => w.id, roomLabel: (x) => x }, undefined, st2.archivedStates());
  assert.equal(facts.length, 1); assert.equal(facts[0]!.archived, true); assert.equal(facts[0]!.members.length, 2);
  assert.equal(facts[0]!.last?.preview.length, 80, "预览照常 (最后一行正文截断存进索引)");
  // 按 id 访问 = 透明恢复, 逐字节相同。
  const s = st2.get(dm)!;
  assert.equal(s.msgs.length, msgsBefore, "恢复后状态完整");
  assert.ok(readFileSync(st2.fileOf(dm)).equals(before), "恢复后逐字节相同");
  assert.ok(!existsSync(gzFileOf(e.arc, dm)), "gz 删掉");
  assert.equal(st2.archived().size, 0, "索引行删掉");
  assert.ok(st2.ids().includes(dm), "回到热集");
  assert.deepEqual(st2.archiveCandidates({ idleMs: IDLE }), [], "恢复后 idle 计时重置 (mtime 是恢复那一刻)");
  // 恢复后照常写。
  put(st2, dm, { author: W(A), text: "again" }, OLD + 3000); // 行时间仍旧: 下面再归档一次要它
  assert.equal(e.open().get(dm)!.msgs.length, msgsBefore + 1);
  // append 路径也透明: 再归档一次, 不先 get, 直接 append (dm 两人再对话)。
  const st3 = e.open();
  readAll(st3, dm, OLD + 4000); age(st3, dm);
  assert.ok((await st3.archive(dm, { idleMs: IDLE })).ok);
  st3.append(dm, [{ op: "watch", at: Date.now(), room: dm, who: W(A), on: false }]);
  assert.ok(existsSync(st3.fileOf(dm)) && st3.archived().size === 0, "append 先恢复再写");
  assert.equal(e.open().get(dm)!.msgs.length, msgsBefore + 1);
}

// ③ 原子性: 异步段里有写入 → 放弃, 原文件为准, 不留 gz
{
  const e = fresh();
  const st = e.open();
  mk(st, dm, [W(A), W(B)]); put(st, dm, { author: W(A), text: "x" }); readAll(st, dm); age(st, dm);
  const p = st.archive(dm, { idleMs: IDLE });
  // archive 的同步前半段已跑完, 现在在 await 里: 这时来一条写入。
  st.append(dm, [{ op: "watch", at: Date.now(), room: dm, who: W(A), on: false }]);
  const r = await p;
  assert.equal(r.ok, false); assert.ok(!r.ok && (r.reason === "changed" || r.reason === "recent"), "中途写入 = 不归: " + JSON.stringify(r));
  assert.ok(existsSync(st.fileOf(dm)), "原文件还在");
  assert.ok(!existsSync(gzFileOf(e.arc, dm)) && !readdirSync(e.arc).some((f) => f.endsWith(".tmp")), "不留 gz / tmp");
  assert.equal(st.archived().size, 0);
  // 同一 room 并发两次: 第二次 busy。
  age(st, dm);
  const [r1, r2] = await Promise.all([st.archive(dm, { idleMs: IDLE }), st.archive(dm, { idleMs: IDLE })]);
  assert.ok(r1.ok !== r2.ok, "并发两次只成一次");
}

// ④ 崩溃自愈 (boot 时)
{
  const e = fresh();
  const st = e.open();
  const mkCold = (id: string, a: string, b: string): Buffer => {
    mk(st, id, [W(a), W(b)]); put(st, id, { author: W(a), text: "x" }); readAll(st, id); age(st, id);
    return readFileSync(st.fileOf(id));
  };
  const d1 = dmRoomId(uid(11), uid(12)), d2 = dmRoomId(uid(13), uid(14)), d3 = dmRoomId(uid(15), uid(16)), d4 = dmRoomId(uid(17), uid(18));
  const raw1 = mkCold(d1, uid(11), uid(12));
  const raw2 = mkCold(d2, uid(13), uid(14));
  mkCold(d3, uid(15), uid(16));
  const raw4 = mkCold(d4, uid(17), uid(18));
  assert.ok((await st.archive(d2, { idleMs: IDLE })).ok);
  assert.ok((await st.archive(d3, { idleMs: IDLE })).ok);
  // (a) 归档写到一半: gz 已 rename、原文件还在 (崩在写索引 / 删原文件之前) → 原文件为准, 删 gz。
  writeFileSync(gzFileOf(e.arc, d1), gzipSync(raw1));
  // (b) 半截 tmp → 删。
  writeFileSync(gzFileOf(e.arc, d4) + ".tmp", "half");
  writeFileSync(restoreTmpOf(st.fileOf(d4)), "half");
  // (c) 恢复写到一半: 原文件已 rename 回来, 索引行与 gz 还在 → 原文件为准。
  writeFileSync(st.fileOf(d2), raw2);
  // (d) 索引丢了一行 (gz 在、原文件不在) → 从 gz 补索引行。
  const idx = JSON.parse(readFileSync(join(e.arc, "index.json"), "utf8"));
  delete idx.rooms[d3];
  // (e) 索引里有、gz 没了 → 删索引行。
  idx.rooms["dm:ghost|ghost2"] = { ...idx.rooms[d2], id: "dm:ghost|ghost2" };
  writeFileSync(join(e.arc, "index.json"), JSON.stringify(idx));
  const st2 = e.open();
  assert.ok(!existsSync(gzFileOf(e.arc, d1)), "(a) 原文件在, gz 删掉");
  assert.ok(readFileSync(st2.fileOf(d1)).equals(raw1), "(a) 原文件不动");
  assert.ok(!readdirSync(e.arc).some((f) => f.endsWith(".tmp")) && !existsSync(restoreTmpOf(st2.fileOf(d4))), "(b) 半截临时文件删掉");
  assert.ok(readFileSync(st2.fileOf(d4)).equals(raw4), "(b) 原文件不动");
  assert.ok(!existsSync(gzFileOf(e.arc, d2)) && !st2.archived().has(d2), "(c) 已恢复的: gz 与索引行都清掉");
  assert.ok(st2.ids().includes(d2) && st2.get(d2)!.msgs.length === 1, "(c) 原文件可读");
  assert.ok(st2.archived().has(d3), "(d) 从 gz 补回索引行");
  assert.equal(st2.get(d3)!.msgs.length, 1, "(d) 补回的也能透明恢复");
  assert.ok(!st2.archived().has("dm:ghost|ghost2"), "(e) 没有 gz 的索引行删掉");
  // (f) 索引文件坏了 → 从 gz 全量重建。
  assert.ok((await st2.archive(d4, { idleMs: IDLE })).ok);
  writeFileSync(join(e.arc, "index.json"), "{not json");
  const rep = healArchive(e.arc, e.rooms);
  assert.ok(rep.index.rooms[d4], "(f) 坏索引从 gz 重建");
  assert.ok(rep.fixed.some((x) => x.includes("索引读不出")));
  // (g) 校验和不符 → fail closed (RoomBroken), gz 原地不动。
  const st3 = e.open();
  writeFileSync(gzFileOf(e.arc, d4), gzipSync(Buffer.from('{"op":"open","room":"tampered"}\n')));
  assert.throws(() => st3.get(d4), RoomBroken, "(g) 校验不符拒绝恢复");
  assert.ok(existsSync(gzFileOf(e.arc, d4)), "(g) gz 不删");
  assert.ok(!existsSync(st3.fileOf(d4)), "(g) 不写半份原文件");
}

// ⑤ 显式 restore + 不是归档的 room 不动
{
  const e = fresh();
  const st = e.open();
  mk(st, dm, [W(A), W(B)]); readAll(st, dm); age(st, dm);
  assert.equal(st.restore(dm), false, "没归档 = false");
  assert.ok((await st.archive(dm, { idleMs: IDLE })).ok);
  const again = await st.archive(dm, { idleMs: IDLE });
  assert.ok(!again.ok && again.reason === "missing", "已归档的再归档不会触发恢复");
  assert.ok(!existsSync(st.fileOf(dm)));
  assert.equal(st.restore(dm), true);
  assert.ok(existsSync(st.fileOf(dm)));
}

// ⑥ msgIdOf 与 hash 在归档前后一致 (注入头 #hash8 → 归档 room)
assert.equal(msgIdOf(dm, 3).startsWith(roomHash(dm)), true);

console.log("room-archive: 条件判定 / 原子性 / 崩溃自愈 / 恢复透明 / 绑定 room 不归档 / 有 duty 或未读不归档, rc=0");
