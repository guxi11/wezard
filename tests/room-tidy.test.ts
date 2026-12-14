// room-tidy: 名册已无的 uid 任何 room 都退; dm / adhoc 里交差的执行者退; 绑定 room 不按闲置清。
import assert from "node:assert/strict";
import { applyOp, foldRoom, msgIdOf, roomHost, type MsgRow, type RoomState, type Who } from "../shared/room.js";
import { selectTidy, tidyLeaveOps, type TidyCtx } from "../daemon/room-tidy.js";
import { uid, W } from "./room-fixture.js";

const T0 = 1_000_000_000_000;
const HOUR = 3600_000;
const DAEMON_W: Who = { kind: "daemon", id: "wezard" };
const mk = (id: string, kind: "adhoc" | "dm" | "wecom-group", members: Who[]): RoomState => {
  const s = foldRoom(id, [{ op: "open", at: T0, room: id, kind, by: DAEMON_W } as never]);
  members.forEach((who, i) => applyOp(s, { op: "join", at: T0 + i, room: id, who, ord: s.nextOrd, via: "spawn", by: DAEMON_W }));
  return s;
};
const say = (s: RoomState, author: Who, at: number, extra: Partial<MsgRow> = {}): void => {
  const seq = s.seq + 1;
  applyOp(s, { op: "msg", at, room: s.id, id: msgIdOf(s.id, seq), seq, author, ord: 0, speak: "member", kind: "say", text: "m" + seq, origin: "tool", wake: [], ...extra } as MsgRow);
};
const host = W(uid(1)), done = W(uid(2)), worker = W(uid(3)), ghost = W(uid(4)), watcher = W(uid(5)), asker = W(uid(6)), fresh = W(uid(7));
const alive = new Set([host, done, worker, watcher, asker, fresh].map((w) => w.id));
const ctx = (now: number, settleHours = 6): TidyCtx => ({ now, settleMs: settleHours * HOUR, graceMs: 10 * 60_000, known: (u) => alive.has(u) });
const ids = (ds: { who: Who }[]): string[] => ds.map((d) => d.who.id).sort();

// ① adhoc: host / 开账者 / 被问者 / 订阅者 / 刚入群 留; 交差的与名册已无的退
{
  const s = mk("adhoc:aaaa1111", "adhoc", [host, done, worker, ghost, watcher, asker]);
  say(s, host, T0 + 1 * HOUR, { kind: "task", to: [worker], text: "做" });         // worker 欠账
  say(s, asker, T0 + 1 * HOUR, { kind: "ask", to: [host], text: "问" });           // asker 的账开在 host 名下: asker 还在等
  applyOp(s, { op: "watch", at: T0 + HOUR, room: s.id, who: watcher, on: true });
  const now = T0 + 20 * HOUR;
  const out = selectTidy(s, ctx(now));
  assert.deepEqual(ids(out), [done.id, ghost.id].sort());
  assert.match(out.find((d) => d.who.id === ghost.id)!.why, /名册已无此身份/);
  assert.match(out.find((d) => d.who.id === done.id)!.why, /交差退群/);
  // 落账后 host 不变, 退的人没了, 且幂等
  const ops = tidyLeaveOps(s, out, now);
  const seqs = ops.filter((o) => o.op === "msg").map((o) => (o as MsgRow).seq);
  assert.equal(new Set(seqs).size, seqs.length);
  ops.forEach((o) => applyOp(s, o));
  assert.equal(s.members.has("wizard:" + done.id), false);
  assert.deepEqual(roomHost(s), host);
  assert.deepEqual(selectTidy(s, ctx(now)), []);
}

// ② 刚入群 (grace) 与 settle 窗内说过话的不退; settleMin=0 只清名册已无的
{
  const s = mk("adhoc:bbbb2222", "adhoc", [host, done, ghost]);
  say(s, done, T0 + 19 * HOUR);
  const now = T0 + 20 * HOUR;
  assert.deepEqual(ids(selectTidy(s, ctx(now))), [ghost.id], "done 刚说过话");
  applyOp(s, { op: "join", at: now - 60_000, room: s.id, who: W(uid(8)), ord: s.nextOrd, via: "spawn", by: DAEMON_W });
  assert.equal(selectTidy(s, ctx(now)).some((d) => d.who.id === uid(8)), false, "刚入群宽限内不判 (名册还没落)");
  assert.deepEqual(ids(selectTidy(s, ctx(T0 + 100 * HOUR, 0))), [ghost.id, uid(8)].sort(), "settleMs=0: 只剩名册已无的");
}

// ③ 绑定 room: 只清名册已无的, 闲置的活身份不动; dm 两端不动
{
  const g = mk("chat:wrTESTTIDY00000000000000000000000", "wecom-group", [host, done, ghost]);
  assert.deepEqual(ids(selectTidy(g, ctx(T0 + 100 * HOUR))), [ghost.id]);
  const dm = mk("dm:" + [done.id, worker.id].sort().join("|"), "dm", [done, worker, host]);
  assert.deepEqual(ids(selectTidy(dm, ctx(T0 + 100 * HOUR))), [host.id], "两端留, 多出来的闲置者退");
}
console.log("room-tidy: all assertions passed");
