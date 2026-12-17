// duty 逾期: 纯判定 (两级阈值 / 0 关 / progress 重置 / daemon 行不重置 / 去重 / join-req 与已关不算)
// + daemon 扫描落账 (trigger 唤醒处理人; group 记账 + 非绑定 room 通知 home 群, 都不唤醒)。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../daemon/rooms.js";
import { createRoomHub } from "../daemon/room-hub.js";
import { createOverdueScan } from "../daemon/room-overdue.js";
import { applyOp, DAEMON, type MsgRow, type Who } from "../shared/room.js";
import { buildClosedDone, buildDescendantActivity, buildOpenChildDuties, groupSysOf, overdueDue, overdueStateOf, zombieSysOf } from "../shared/room-overdue.js";
import { H, room as mkRoom, say, uid, W } from "./room-fixture.js";

const MIN = 60_000;
const O = { remindMs: 60 * MIN, groupMs: 120 * MIN };
const A = W(uid(1)), B = W(uid(2)), C = W(uid(3));
type S = ReturnType<typeof mkRoom>;
const levels = (s: S, now: number, o = O, known?: (u: string) => boolean) => overdueDue(s, now, o, known).map((h) => h.holder.id.slice(-1) + ":" + h.level);
const mk = (to: Who[] = [B], members: Who[] = [A, B, C]) => {
  const s = mkRoom("adhoc:x", members);
  const ask = say(s, { author: A, kind: "ask", to, text: "干活" }, { now: 0 });
  return { s, ask };
};
const daemonRow = (s: S, sys: string, at: number, re: string, to?: Who[]): MsgRow => {
  const row = { op: "msg", at, room: s.id, id: "z" + (s.seq + 1), seq: s.seq + 1, author: DAEMON, ord: 0, speak: "daemon", kind: sys === "overdue-remind" ? "trigger" : "system", text: "t", re: [re], ...(to ? { to } : {}), wake: [], origin: "daemon", sys } as MsgRow;
  applyOp(s, row);
  return row;
};
const seen = (s: S, who: Who, seq: number): void => { applyOp(s, { op: "seen", at: 1, room: s.id, who, seq }); };

// 两级阈值; 同一次判定 group 要等 remind 送到, 所以只给 remind
{
  const { s } = mk();
  assert.deepEqual(levels(s, 59 * MIN), []);
  assert.deepEqual(levels(s, 60 * MIN), ["2:remind"]);
  assert.deepEqual(levels(s, 120 * MIN), ["2:remind"], "remind 还没写 → group 不报");
  assert.deepEqual(levels(s, 120 * MIN, { remindMs: 0, groupMs: 120 * MIN }), ["2:group"], "remind 关 (0) 时 group 只看自己的阈值");
  assert.deepEqual(levels(s, 120 * MIN, { remindMs: 60 * MIN, groupMs: 0 }), ["2:remind"], "group 关");
  assert.deepEqual(levels(s, 999 * MIN, { remindMs: 0, groupMs: 0 }), []);
}
// ① group 等 remind 被 holder 的 seen 越过
{
  const { s, ask } = mk();
  const r = daemonRow(s, "overdue-remind", 61 * MIN, ask.id, [B]);
  assert.deepEqual(levels(s, 130 * MIN), [], "remind 已写但 B 没读到 → 不报 group, 也不重复 remind");
  seen(s, B, r.seq - 1);
  assert.deepEqual(levels(s, 130 * MIN), [], "游标没越过 trigger");
  seen(s, B, r.seq);
  assert.deepEqual(levels(s, 130 * MIN), ["2:group"], "读到了 → group");
  daemonRow(s, groupSysOf(B.id), 131 * MIN, ask.id);
  assert.deepEqual(levels(s, 999 * MIN), [], "两级都给过 (daemon 行不重置计时)");
  say(s, { author: B, kind: "reply", re: [ask.id], status: "progress", statusGiven: true, text: "在做" }, { now: 200 * MIN });
  assert.deepEqual(levels(s, 259 * MIN), [], "progress 重新计时");
  assert.deepEqual(levels(s, 260 * MIN), [], "退避: 上次催了只换来 progress, 间隔翻倍到 120 分钟");
  assert.deepEqual(levels(s, 319 * MIN), [], "还差 1 分钟");
  assert.deepEqual(levels(s, 320 * MIN), ["2:remind"], "新一段空闲 (翻倍后) 会再给");
}
// ④ 按 holder 算: B 的 progress 不重置 C; 提醒 to 不含 C 不算给过 C
{
  const { s, ask } = mk([B, C]);
  say(s, { author: B, kind: "reply", re: [ask.id], status: "progress", statusGiven: true, text: "在做" }, { now: 50 * MIN });
  assert.deepEqual(levels(s, 70 * MIN), ["3:remind"], "C 的计时没被 B 重置, B 的被重置");
  daemonRow(s, "overdue-remind", 71 * MIN, ask.id, [C]);
  assert.deepEqual(levels(s, 112 * MIN), ["2:remind"], "给 C 的提醒不算给过 B");
  say(s, { author: A, kind: "say", re: [ask.id], text: "补充" }, { now: 100 * MIN });
  assert.deepEqual(levels(s, 150 * MIN), [], "提问者的补充重置所有 holder");
}
// ⑤ 老账本里的 move 行 (room_transfer 已删, 读侧 fold 照常折叠): 算一次活动, 新 holder 重新收提醒
{
  const { s, ask } = mk();
  daemonRow(s, "overdue-remind", 61 * MIN, ask.id, [B]);
  applyOp(s, { op: "move", at: 100 * MIN, room: s.id, duty: ask.id, from: B, to: C, by: A });
  assert.deepEqual(levels(s, 150 * MIN), [], "转交重新计时");
  assert.deepEqual(levels(s, 160 * MIN), ["3:remind"], "新 holder 收到提醒");
}
// ⑥ 无主 duty 跳过
{
  const { s } = mk([B], [A, B]);
  assert.deepEqual(levels(s, 999 * MIN, O, (u) => u !== B.id), [], "名册上查无此人");
  applyOp(s, { op: "leave", at: 5, room: s.id, who: B, by: A });
  assert.deepEqual(levels(s, 999 * MIN), [], "holder 已不是成员");
}
// join-req / 已关 duty 不算
{
  const { s, ask } = mk();
  say(s, { author: B, kind: "reply", re: [ask.id], status: "done", statusGiven: true, text: "好了" }, { now: 5 * MIN });
  assert.deepEqual(levels(s, 999 * MIN), [], "已关");
  const d = W(uid(4));
  say(s, { author: d, kind: "join-req", text: "我想进" }, { now: 6 * MIN });
  assert.deepEqual(levels(s, 999 * MIN), [], "join-req 不算");
}

// ── 人名下的 duty: 可重复提醒 (groupMs 首行 → backoff 翻倍间隔 → humanMaxReminds 上限 → 活动清零) ────
{
  const Hu = H("user:u1");
  const s = mkRoom("adhoc:hu", [A, Hu]);
  const ask = say(s, { author: A, kind: "ask", to: [Hu], text: "请确认" }, { now: 0 });
  const lv = (now: number, o = O) => overdueDue(s, now, o).filter((h) => h.duty.msg === ask.id).map((h) => h.level + ":" + h.reminds + (h.final ? ":final" : ""));
  assert.deepEqual(lv(119 * MIN), [], "不到 groupMs");
  assert.deepEqual(lv(120 * MIN), ["group:1"], "第 1 次: groupMs");
  daemonRow(s, groupSysOf(Hu.id), 120 * MIN, ask.id);
  assert.deepEqual(lv(359 * MIN), [], "第 2 次按距上一条提醒行计时: 120 + 120×2 = 360");
  assert.deepEqual(lv(360 * MIN), ["group:2"], "第 2 次: backoff 翻倍 (距第 1 条提醒 240 分钟)");
  daemonRow(s, groupSysOf(Hu.id), 360 * MIN, ask.id);
  assert.deepEqual(lv(839 * MIN), [], "第 3 次: 360 + 120×4 = 840");
  assert.deepEqual(lv(840 * MIN), ["group:3:final"], "第 3 次 = humanMaxReminds 缺省 3, 标 final");
  daemonRow(s, groupSysOf(Hu.id), 840 * MIN, ask.id);
  assert.deepEqual(lv(9999 * MIN), [], "到上限后不再提醒 (也不刷屏)");
  // 上限可配: 0 = 不设上限; 1 = 只提醒一次; backoff 1 = 间隔不退避
  assert.deepEqual(lv(9999 * MIN, { ...O, humanMaxReminds: 0 }), ["group:4"], "0 = 不设上限 (120×2³)");
  const s2 = mkRoom("adhoc:hu2", [A, Hu]);
  const ask2 = say(s2, { author: A, kind: "ask", to: [Hu], text: "只催一次" }, { now: 0 });
  const lv2 = (now: number, o = O) => overdueDue(s2, now, o).filter((h) => h.duty.msg === ask2.id).map((h) => h.level + ":" + h.reminds + (h.final ? ":final" : ""));
  assert.deepEqual(lv2(120 * MIN, { ...O, humanMaxReminds: 1 }), ["group:1:final"]);
  daemonRow(s2, groupSysOf(Hu.id), 120 * MIN, ask2.id);
  assert.deepEqual(lv2(9999 * MIN, { ...O, humanMaxReminds: 1 }), []);
  daemonRow(s2, groupSysOf(Hu.id), 200 * MIN, ask2.id);
  assert.deepEqual(lv2(320 * MIN, { ...O, backoff: 1, humanMaxReminds: 0 }), ["group:3"], "backoff 1: 每次间隔都是 groupMs");
  const s3 = mkRoom("adhoc:hu3", [A, Hu]);
  say(s3, { author: A, kind: "ask", to: [Hu], text: "关掉" }, { now: 0 });
  assert.deepEqual(overdueDue(s3, 9999 * MIN, { remindMs: 60 * MIN, groupMs: 0 }), [], "groupMs 0 = 关这一级");
  // 人 / 提问者的一句新话把计数清零
  const s4 = mkRoom("adhoc:hu4", [A, Hu]);
  const ask4 = say(s4, { author: A, kind: "ask", to: [Hu], text: "确认一下" }, { now: 0 });
  const lv4 = (now: number) => overdueDue(s4, now, O).filter((h) => h.duty.msg === ask4.id).map((h) => h.level + ":" + h.reminds);
  daemonRow(s4, groupSysOf(Hu.id), 120 * MIN, ask4.id);
  assert.deepEqual(lv4(359 * MIN), []);
  assert.deepEqual(lv4(360 * MIN), ["group:2"]);
  // 久无活动不会一轮扫描连发多条: 4 天后第 1 条落盘, 下一轮 (一分钟后) 还没到退避间隔
  const s5 = mkRoom("adhoc:hu5", [A, Hu]);
  const ask5 = say(s5, { author: A, kind: "ask", to: [Hu], text: "几个月前的" }, { now: 0 });
  const lv5 = (now: number) => overdueDue(s5, now, O).filter((h) => h.duty.msg === ask5.id).map((h) => h.level + ":" + h.reminds);
  assert.deepEqual(lv5(4 * 1440 * MIN), ["group:1"], "4 天无活动: 第 1 条");
  daemonRow(s5, groupSysOf(Hu.id), 4 * 1440 * MIN, ask5.id);
  assert.deepEqual(lv5(4 * 1440 * MIN + 2 * MIN), [], "下一轮不退避就不连发");
  assert.deepEqual(lv5(4 * 1440 * MIN + 239 * MIN), [], "还没到 120×2");
  assert.deepEqual(lv5(4 * 1440 * MIN + 240 * MIN), ["group:2"], "按距上一条提醒行计时");
  say(s4, { author: A, kind: "say", re: [ask4.id], text: "补充一句" }, { now: 300 * MIN });
  assert.deepEqual(lv4(419 * MIN), [], "活动后重新计时");
  assert.deepEqual(lv4(420 * MIN), ["group:1"], "计数清零, 又从第 1 次起算");
  say(s4, { author: Hu, kind: "say", text: "收到" }, { now: 500 * MIN });
  assert.deepEqual(lv4(9999 * MIN), [], "人回话关账");
}

// 人名下的 duty 不要求人在成员表里 (频道帖子 room 里人话按 author 落行, 人不进成员表) —— 与 staleGc 同口径:
// 逾期 group / humanMaxReminds / humanCloseMs 在真实 room 里都要生效 (之前成员检查把它们变成死代码)。
{
  const Hu = H("user:notmember");
  const s = mkRoom("chat:wrTopic", [A]); // 只有 wizard A 是成员, 人 Hu 不在成员表
  const q = say(s, { author: Hu, kind: "say", origin: "inbound", text: "在吗" }, { now: 0 });
  const n = say(s, { author: A, kind: "reply", re: [q.id], status: "need", statusGiven: true, text: "哪个?" }, { now: 0 });
  assert.equal(s.members.has("human:" + Hu.id), false, "前提: 人不在成员表");
  const hs = overdueDue(s, 121 * MIN, O).filter((h) => h.holder.kind === "human");
  assert.deepEqual(hs.map((h) => h.duty.msg + ":" + h.level), [n.id + ":group"], "人不在成员表也照样逾期 group");
  assert.equal(overdueStateOf(s, s.duties.get(n.id + "@" + "human:" + Hu.id)!, 121 * MIN, O).overdue, true, "看板口径同样超时");
  // 到 humanMaxReminds 后按 humanCloseMs 收账
  const oc = { ...O, humanMaxReminds: 1, humanCloseMs: 60 * MIN };
  assert.deepEqual(overdueDue(s, 121 * MIN, oc).filter((h) => h.holder.kind === "human").map((h) => h.level), ["group"], "第 1 次 (也是最后一次)");
  daemonRow(s, groupSysOf(Hu.id), 121 * MIN, n.id);
  assert.deepEqual(overdueDue(s, 181 * MIN, oc).filter((h) => h.holder.kind === "human").map((h) => h.level), ["close"], "宽限过完 → close");
}

// 僵尸账升级: wizard 名下 duty 在普通 group 之后空闲满 zombieMs 再落一行 (按 zombieMs 重复), 不永久静默
{
  const { s, ask } = mk();
  const zO = { ...O, zombieMs: 1440 * MIN };
  const r = daemonRow(s, "overdue-remind", 61 * MIN, ask.id, [B]);
  seen(s, B, r.seq);
  daemonRow(s, groupSysOf(B.id), 131 * MIN, ask.id);
  assert.deepEqual(levels(s, 999 * MIN, zO), [], "还没到 zombieMs");
  const zh = overdueDue(s, 1440 * MIN, zO).filter((h) => h.duty.msg === ask.id);
  assert.deepEqual(zh.map((h) => h.level + ":" + !!h.zombie), ["group:true"], "到 zombieMs → 僵尸升级行");
  daemonRow(s, zombieSysOf(B.id), 1441 * MIN, ask.id);
  assert.equal(overdueDue(s, 2000 * MIN, zO).filter((h) => h.zombie).length, 0, "同一间隔内不重复");
  assert.equal(overdueDue(s, 1441 * MIN + 1440 * MIN, zO).filter((h) => h.zombie).length, 1, "再过一个 zombieMs 再落一行");
  // zombieMs 0 = 关
  assert.equal(overdueDue(s, 1441 * MIN + 1440 * MIN, { ...O, zombieMs: 0 }).filter((h) => h.zombie).length, 0, "0 = 关");
}

const dir = mkdtempSync(join(tmpdir(), "room-overdue-"));
const store = openRoomStore(dir);
let clock = 1_000_000;
const names: Record<string, { target: string; name: string }> = {
  [uid(1)]: { target: "chat:wrG", name: "lead" },
  [uid(2)]: { target: "chat:wrG#b", name: "b" },
};
const nameOf = (w: Who): string => (w.kind === "wizard" ? "." + (names[w.id]?.name ?? w.id) : w.id);
const log = { info: () => {}, warn: () => {}, child: () => log } as never;
const hub = createRoomHub({
  store, log, now: () => clock, wizardOf: (u) => names[u], nameOf,
  roomLabel: (r) => r, mirror: async () => true, live: async () => false, idle: async () => true,
  interrupt: async () => {}, paste: async () => "ok",
});
store.ensure("chat:wrG", { at: 1, kind: "wecom-group", by: DAEMON });
hub.write("chat:wrG", [{ op: "join", at: 1, room: "chat:wrG", who: A, ord: 1, via: "founder", by: DAEMON }]);
const dm = "adhoc:g2";
store.ensure(dm, { at: 1, kind: "adhoc", by: DAEMON });
hub.write(dm, [
  { op: "join", at: 1, room: dm, who: A, ord: 1, via: "founder", by: DAEMON },
  { op: "join", at: 2, room: dm, who: B, ord: 2, via: "spawn", by: A },
]);
const ask = hub.append(dm, { author: A, kind: "ask", origin: "tool", to: [B], text: "改 x" });
assert.ok(ask.ok);
const id = ask.ok ? ask.row.id : "";
const askAt = ask.ok ? ask.row.at : 0;
const failRooms = new Set<string>();
const mkScan = (over: { remindMin?: number; isBusy?: (u: string) => Promise<boolean> | boolean } = {}) => createOverdueScan({
  log, now: () => clock, thresholds: () => ({ remindMin: over.remindMin ?? 60, groupMin: 120 }), rooms: store.ids,
  stateOf: (r) => store.get(r),
  append: (r, d, extra) => { if (failRooms.has(r)) throw new Error("corrupt"); return hub.append(r, d, extra); },
  wizardOf: (u) => names[u], nameOf, roomLabel: (r) => r,
  ...(over.isBusy ? { isBusy: over.isBusy } : {}),
});
const scan = mkScan();
const Z = { remind: 0, group: 0, mirrored: 0 };
const remindsIn = (room: string): number => store.get(room)!.msgs.filter((m) => m.sys === "overdue-remind").length;
clock = askAt + 30 * MIN;
assert.deepEqual(await scan.scan(), Z);
clock = askAt + 61 * MIN;
assert.deepEqual(await scan.scan(), { ...Z, remind: 1 });
const trig = store.get(dm)!.msgs.find((m) => m.sys === "overdue-remind")!;
assert.equal(trig.kind, "trigger");
assert.deepEqual(trig.re, [id]);
assert.ok(trig.wake.includes(uid(2)), "trigger 唤醒处理人");
assert.deepEqual(await scan.scan(), Z, "不重复");
// ① remind 还没被读到 (游标未越过): 120 分钟也不报 group
clock = askAt + 121 * MIN;
assert.deepEqual(await scan.scan(), Z, "B 没读到 remind → group 等着");
store.append(dm, [{ op: "seen", at: clock, room: dm, who: B, seq: trig.seq }]);
assert.deepEqual(await scan.scan(), { ...Z, group: 1, mirrored: 1 });
const g = store.get(dm)!.msgs.find((m) => m.sys?.startsWith("overdue-group"))!;
assert.equal(g.kind, "system");
assert.deepEqual(g.wake, [], "group 行不唤醒任何人");
const home = store.get("chat:wrG")!.msgs.find((m) => m.sys === "overdue-group")!;
assert.ok(home, "home 群有通知行");
assert.deepEqual(home.wake, []);
assert.match(home.text, /\.b 名下 .* \(来自 \.lead, 在 adhoc:g2\) 已 121 分钟/);
assert.deepEqual(await scan.scan(), Z, "group 也不重复");
// 重新 new 一个 scan 实例 (等于 daemon 重启): 去重在账本里, 不重复
assert.deepEqual(await mkScan().scan(), Z, "新实例不重复");

// ② 唤醒预算用尽 (10 分钟内 20 次): remind 仍然真的唤醒
{
  const r2 = "adhoc:g3";
  store.ensure(r2, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r2, [
    { op: "join", at: 1, room: r2, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r2, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const base = clock;
  const k = hub.append(r2, { author: A, kind: "ask", origin: "tool", to: [B], text: "预算" });
  assert.ok(k.ok);
  for (let i = 0; i < 25; i++) hub.append(r2, { author: A, kind: "say", origin: "tool", to: [B], text: "噪音 " + i });
  clock = base + 61 * MIN;
  await mkScan().scan();
  const t2 = store.get(r2)!.msgs.find((m) => m.sys === "overdue-remind")!;
  assert.ok(t2 && t2.wake.includes(uid(2)), "预算用尽 remind 也带 wake");
}

// ③ 失败隔离: 一个 room 抛错不饿死别的 room (坏的 room 先于好的); 绑定 room 的 group 只记一行不走 home
{
  const bound = "chat:wrG";
  const k = hub.append(bound, { author: A, kind: "ask", origin: "tool", to: [A], text: "自己" });
  void k;
  const bad = "adhoc:bad";
  store.ensure(bad, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(bad, [
    { op: "join", at: 1, room: bad, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: bad, who: B, ord: 2, via: "spawn", by: A },
  ]);
  hub.append(bad, { author: A, kind: "ask", origin: "tool", to: [B], text: "坏账" });
  failRooms.add(bad);
  const before = store.get(dm)!.msgs.length;
  clock += 300 * MIN;
  const out = await mkScan().scan();
  assert.ok(out.remind >= 1, "好 room 的 duty 照常处理: " + JSON.stringify(out));
  assert.ok(store.get(dm)!.msgs.length >= before);
  failRooms.clear();
}
{
  // 绑定 room: 人在群里 @ wizard → 人话 duty; group 行只在本 room 记一行
  const bound = "chat:wrH";
  names[uid(5)] = { target: "chat:wrH", name: "h" };
  const E = W(uid(5));
  store.ensure(bound, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(bound, [{ op: "join", at: 1, room: bound, who: E, ord: 1, via: "founder", by: DAEMON }]);
  hub.append(bound, { author: { kind: "human", id: "user:u1" }, kind: "say", origin: "inbound", text: "在吗" });
  const sc = mkScan();
  clock += 61 * MIN;
  await sc.scan();
  const tr = store.get(bound)!.msgs.find((m) => m.sys === "overdue-remind")!;
  assert.ok(tr, "绑定 room 的人话 duty 也提醒");
  store.append(bound, [{ op: "seen", at: clock, room: bound, who: E, seq: tr.seq }]);
  clock += 61 * MIN;
  const homeNotices = (): number => store.get("chat:wrG")!.msgs.filter((m) => m.sys === "overdue-group").length;
  const homeBefore = homeNotices();
  // 只看本 room: scan 现在会 await (探忙), 期间 hub 的泵可能把别的 room 的提醒投出去 → 那边的
  // group 级是否触发取决于投递时刻, 不是这条用例要断言的东西。
  const out2 = await sc.scan();
  assert.equal(out2.remind, 0, "没有新的 remind");
  assert.equal(store.get(bound)!.msgs.filter((m) => m.sys?.startsWith("overdue-group")).length, 1);
  assert.equal(homeNotices(), homeBefore, "绑定 room 不走 home 群");
}
// ⑦ progress 与普通 duty 同一套阈值 (3 分钟): progress 只把计时推到自己那一行, 不豁免、不单独计时
{
  const r = "adhoc:p3";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", to: [B], text: "进度账" });
  assert.ok(k.ok);
  const sc3 = mkScan({ remindMin: 3 });
  clock += 10 * MIN;
  hub.append(r, { author: B, kind: "reply", re: [k.ok ? k.row.id : ""], status: "progress", statusGiven: true, text: "做着" });
  const progAt = clock;
  clock = progAt + 2 * MIN;
  await sc3.scan();
  assert.equal(remindsIn(r), 0, "progress 后 2 分钟不催");
  clock = progAt + 3 * MIN;
  await sc3.scan();
  assert.equal(remindsIn(r), 1, "progress duty 满 3 分钟照催");
}
// ⑧ 处理人忙 (跑着这一轮 / 停在审批框上) 不催; 闲下来下一轮再催; 探不出来当忙
{
  const mkAskRoom = (id: string): string => {
    store.ensure(id, { at: 1, kind: "adhoc", by: DAEMON });
    hub.write(id, [
      { op: "join", at: 1, room: id, who: A, ord: 1, via: "founder", by: DAEMON },
      { op: "join", at: 2, room: id, who: B, ord: 2, via: "spawn", by: A },
    ]);
    hub.append(id, { author: A, kind: "ask", to: [B], text: "忙不忙" });
    return id;
  };
  const rBusy = mkAskRoom("adhoc:busy1");
  clock += 3 * MIN;
  await mkScan({ remindMin: 3, isBusy: async () => true }).scan();
  assert.equal(remindsIn(rBusy), 0, "处理人忙 → 不催");
  await mkScan({ remindMin: 3, isBusy: async () => false }).scan();
  assert.equal(remindsIn(rBusy), 1, "闲下来 → 催");
  const rErr = mkAskRoom("adhoc:busy2");
  clock += 3 * MIN;
  await mkScan({ remindMin: 3, isBusy: async () => { throw new Error("tmux 挂了"); } }).scan();
  assert.equal(remindsIn(rErr), 0, "探不出来当忙, 这一轮不催");
}
// ⑨ 跨 room 的下游未关 → 只催下游; 下游关了才催上游 (「执行者已 done、上游没转告人」)
{
  names[uid(3)] = { target: "chat:wrG#c", name: "c" };
  const parent = "adhoc:pchain", childRoom = "adhoc:cchain";
  store.ensure(parent, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(parent, [
    { op: "join", at: 1, room: parent, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: parent, who: B, ord: 2, via: "spawn", by: A },
  ]);
  store.ensure(childRoom, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(childRoom, [
    { op: "join", at: 1, room: childRoom, who: B, ord: 1, via: "spawn", by: A },
    { op: "join", at: 2, room: childRoom, who: C, ord: 2, via: "spawn", by: B },
  ]);
  const up = hub.append(parent, { author: A, kind: "ask", to: [B], text: "上游" });
  assert.ok(up.ok);
  const down = hub.append(childRoom, { author: B, kind: "task", to: [C], for: up.ok ? up.row.id : "", text: "下游" });
  assert.ok(down.ok);
  const sc3 = mkScan({ remindMin: 3 });
  clock += 3 * MIN;
  await sc3.scan();
  assert.equal(remindsIn(childRoom), 1, "先催下游的处理人");
  assert.equal(remindsIn(parent), 0, "下游还开着 → 不催上游");
  hub.append(childRoom, { author: C, kind: "reply", re: [down.ok ? down.row.id : ""], status: "done", text: "交付了" });
  const doneAt = clock;
  clock = doneAt + 2 * MIN;
  await sc3.scan();
  assert.equal(remindsIn(parent), 0, "下游刚关, 上游重新计时");
  clock = doneAt + 3 * MIN;
  await sc3.scan();
  assert.equal(remindsIn(parent), 1, "下游都关了 → 催上游把结果转告人");
}
// ⑥ 派出去的子件 (for 血缘, 可跨 room) 的活动也算 holder 的活动
{
  const dm = (name: string, ms: Who[]) => mkRoom("dm:" + name, ms);
  const { s, ask } = mk(); // A 问 B (room adhoc:x)
  const child = dm("c1", [B, C]);
  const task = say(child, { author: B, kind: "task", to: [C], for: ask.id, text: "子件" }, { now: 10 * MIN });
  const lv = (now: number, states: S[] = [s, child]) => overdueDue(s, now, O, undefined, buildDescendantActivity(states)).map((h) => h.holder.id.slice(-1) + ":" + h.level);
  assert.deepEqual(lv(69 * MIN), [], "派出子件那一刻起算 (子行 at = 10min)");
  assert.deepEqual(lv(70 * MIN), ["2:remind"], "子件也静止满 60 分钟 → 照常提醒");
  assert.deepEqual(levels(s, 70 * MIN), ["2:remind"], "不传索引 = 旧行为");
  say(child, { author: C, kind: "reply", re: [task.id], status: "progress", statusGiven: true, text: "在做" }, { now: 50 * MIN });
  assert.deepEqual(lv(109 * MIN), [], "子件 progress (非 daemon 行) 是活动");
  assert.deepEqual(lv(110 * MIN), ["2:remind"], "子件静止超时后照常");
  daemonRow(child, "overdue-remind", 100 * MIN, task.id, [C]);
  assert.deepEqual(lv(110 * MIN), ["2:remind"], "子件 room 里 daemon 的提醒不算活动");
  say(child, { author: C, kind: "reply", re: [task.id], status: "done", text: "好了" }, { now: 130 * MIN });
  assert.deepEqual(lv(189 * MIN), [], "子件 done 关账那一刻也算活动, 计时从这里重来");
  assert.deepEqual(lv(190 * MIN), ["2:remind"], "轮到 holder 收口: 60 分钟后再提醒");
}
{
  // 孙辈传递: B → C (for ask) → D (for C 的 task)
  const D = W(uid(4));
  const { s, ask } = mk();
  const r1 = mkRoom("dm:c", [B, C]), r2 = mkRoom("dm:d", [C, D]);
  const t1 = say(r1, { author: B, kind: "task", to: [C], for: ask.id, text: "子" }, { now: 5 * MIN });
  const t2 = say(r2, { author: C, kind: "task", to: [D], for: t1.id, text: "孙" }, { now: 6 * MIN });
  const at = (states: S[], now: number) => overdueDue(s, now, O, undefined, buildDescendantActivity(states)).length;
  assert.equal(at([s, r1, r2], 67 * MIN), 1, "孙辈静止 → 提醒");
  say(r2, { author: D, kind: "reply", re: [t2.id], status: "progress", statusGiven: true, text: "孙在做" }, { now: 60 * MIN });
  assert.equal(at([s, r1, r2], 67 * MIN), 0, "孙辈的活动沿血缘传到最上面的 duty");
  assert.equal(at([s, r1], 67 * MIN), 1, "索引里没有孙辈所在 room → 看不到");
  // 深度上限: 链长 7 的最深一环不再向上传
  const rooms = Array.from({ length: 7 }, (_, i) => mkRoom("dm:deep" + i, [B, C]));
  const rows: MsgRow[] = [];
  rooms.forEach((r, i) => rows.push(say(r, { author: B, kind: "task", to: [C], for: i === 0 ? ask.id : rows[i - 1]!.id, text: "链" + i }, { now: 1 * MIN })));
  say(rooms[6]!, { author: C, kind: "reply", re: [rows[6]!.id], status: "progress", statusGiven: true, text: "最深" }, { now: 100 * MIN });
  assert.equal(at([s, ...rooms], 67 * MIN), 1, "超过深度上限 (5) 的远孙辈不再算");
}
{
  // for 写的是名字: 没有任何 msg id 命中它, 忽略; for 成环不死循环
  const { s, ask } = mk();
  const r1 = mkRoom("dm:n", [B, C]);
  say(r1, { author: B, kind: "task", to: [C], for: ".OliveOwen", text: "名字" }, { now: 50 * MIN });
  assert.equal(overdueDue(s, 65 * MIN, O, undefined, buildDescendantActivity([s, r1])).length, 1, "for 是名字 → 不影响");
  const act = buildDescendantActivity([s, r1]);
  assert.equal(act("没有这条"), 0);
  assert.equal(act(ask.id), 0, "没人派出子件 → 0");
}
// ⑦ 递归式: 下游还开着只催下游 (叶子), 上游压住; 下游关掉后上游才按自己的空闲时长收提醒
{
  const { s, ask } = mk(); // A → B
  const child = mkRoom("dm:leaf", [B, C]);
  const task = say(child, { author: B, kind: "task", to: [C], for: ask.id, text: "下游" }, { now: 1 * MIN });
  const O3 = { remindMs: 3 * MIN, groupMs: 120 * MIN };
  const lv = (now: number) => {
    const states = [s, child];
    const open = buildOpenChildDuties(states);
    const idx = buildDescendantActivity(states);
    return [
      ...overdueDue(s, now, O3, undefined, idx, open).map((h) => "p:" + h.holder.id.slice(-1)),
      ...overdueDue(child, now, O3, undefined, idx, open).map((h) => "c:" + h.holder.id.slice(-1)),
    ];
  };
  assert.deepEqual(lv(4 * MIN), ["c:3"], "下游先收, 上游被压住");
  assert.deepEqual(lv(10 * MIN), ["c:3"], "同一空闲周期不重复催; 上游仍压着");
  say(child, { author: C, kind: "reply", re: [task.id], status: "done", text: "好" }, { now: 11 * MIN });
  assert.deepEqual(lv(13 * MIN), [], "下游刚关 (关账那一刻是活动), 上游重新计时");
  assert.deepEqual(lv(14 * MIN), ["p:2"], "下游都关了 → 催上游");
  // 孤儿下游 (处理人不在册) 不拦上游: 催不动它, 再压住上游整条链就静默了
  const { s: s2, ask: ask2 } = mk();
  const orphan = mkRoom("dm:orphan", [B, C]);
  say(orphan, { author: B, kind: "task", to: [C], for: ask2.id, text: "孤儿" }, { now: 1 * MIN });
  assert.equal(buildOpenChildDuties([s2, orphan])(ask2.id), true);
  assert.equal(buildOpenChildDuties([s2, orphan], (u) => u !== C.id)(ask2.id), false, "处理人不在册 → 不算拦住");
}
// ── P2 球在别处 (ballElsewhere) / P3 退避 + 上限 ─────────────────────────────
const need = { kind: "reply" as const, status: "need" as const, statusGiven: true, origin: "tool" as const };
const prog = (s: S, ask: MsgRow, at: number): void => { say(s, { author: B, kind: "reply", re: [ask.id], status: "progress", statusGiven: true, text: "在做" }, { now: at * MIN }); };
// 对 wizard 提问者的 need: 球在提问者手里, 不催 remind; group 照旧 (防互 need 死锁); 提问者回话后球回到 holder, 照催
{
  const { s, ask } = mk();
  say(s, { author: B, ...need, re: [ask.id], text: "要你补一个信息" }, { now: 5 * MIN });
  assert.deepEqual(levels(s, 66 * MIN), [], "最后一句是 need、提问者没回 → 不催 remind");
  assert.deepEqual(levels(s, 124 * MIN), [], "group 还没到 groupMs (距 need 120 分钟)");
  assert.deepEqual(levels(s, 125 * MIN), ["2:group"], "group 照旧按 groupMs: 防两个 wizard 互 need 静默死锁");
  daemonRow(s, groupSysOf(B.id), 126 * MIN, ask.id);
  assert.deepEqual(levels(s, 999 * MIN), [], "group 给过不再给, 也始终没有 remind");
  say(s, { author: A, kind: "say", re: [ask.id], text: "补上了" }, { now: 130 * MIN });
  assert.deepEqual(levels(s, 189 * MIN), [], "提问者回话是活动: 重新计时");
  assert.deepEqual(levels(s, 190 * MIN), ["2:remind"], "球回到 holder → 照催");
}
// 提问者用新 ask 续派 (不 re 旧账): 球已回到 holder 手里, 旧账不能被永久当成「球在对方」而只剩 group
{
  const { s, ask } = mk();
  say(s, { author: B, ...need, re: [ask.id], text: "落点要确认" }, { now: 5 * MIN });
  assert.deepEqual(levels(s, 70 * MIN), [], "提问者没回 → 不催 remind");
  const ask2 = say(s, { author: A, kind: "ask", to: [B], text: "确认，按此 push" }, { now: 6 * MIN });
  say(s, { author: B, kind: "reply", re: [ask2.id], status: "done", statusGiven: true, text: "推完了" }, { now: 7 * MIN });
  assert.deepEqual(levels(s, 67 * MIN), ["2:remind"], "新 ask 已回应 need → 旧账照催 (即使新 ask 已关账)");
  assert.deepEqual(levels(s, 67 * MIN).filter((x) => x.startsWith("2:")), ["2:remind"], "只催旧账; 新 ask 已关");
}
// 提问者 re 那句 need 行 (不 re 原账) 也算回应: 球回到 holder
{
  const { s, ask } = mk();
  const nr = say(s, { author: B, ...need, re: [ask.id], text: "落点要确认" }, { now: 5 * MIN });
  say(s, { author: A, kind: "say", re: [nr.id], text: "按 A 落点" }, { now: 35 * MIN });
  assert.deepEqual(levels(s, 100 * MIN), ["2:remind"], "回应 need 行 → 催旧账");
}
// 前置 after 未满足: holder 还没轮到, 不催 remind; 满足后照催
{
  const s = mkRoom("adhoc:x", [A, B, C]);
  const ask1 = say(s, { author: A, kind: "ask", to: [C], text: "前置" }, { now: 0 });
  const ask2 = say(s, { author: A, kind: "ask", to: [B], after: [ask1.id], text: "等前置" }, { now: 0 });
  const lv = (now: number, done: boolean) => overdueDue(s, now, O, undefined, undefined, undefined, () => done).filter((h) => h.duty.msg === ask2.id).map((h) => h.level);
  assert.deepEqual(lv(70 * MIN, false), [], "after 未满足 → 不催");
  assert.deepEqual(lv(70 * MIN, true), ["remind"], "after 满足 → 照催");
  assert.equal(buildClosedDone([s])(ask1.id), false);
  say(s, { author: C, kind: "reply", re: [ask1.id], status: "done", statusGiven: true, text: "好" }, { now: 10 * MIN });
  assert.equal(buildClosedDone([s])(ask1.id), true, "buildClosedDone 认 done 关账");
}
// P3 退避: 催一次只换来 progress → 间隔翻倍 (60→120→240); 到 maxReminds (2) 后不再 remind, 落一次 group (exhausted)
{
  const { s, ask } = mk();
  daemonRow(s, "overdue-remind", 61 * MIN, ask.id, [B]);
  prog(s, ask, 62);
  assert.deepEqual(levels(s, 62 * MIN + 119 * MIN), [], "第 2 次间隔 = 60×2");
  assert.deepEqual(levels(s, 62 * MIN + 120 * MIN), ["2:remind"]);
  daemonRow(s, "overdue-remind", 183 * MIN, ask.id, [B]);
  prog(s, ask, 184);
  const hits = (now: number) => overdueDue(s, now, O);
  assert.deepEqual(hits(184 * MIN + 239 * MIN).filter((h) => h.level === "remind"), [], "连催 2 次只换来 progress → 不再 remind (哪怕过了 240 分钟)");
  assert.deepEqual(hits(184 * MIN + 119 * MIN), [], "group 还没到 min(groupMs, 下次间隔)");
  const g = hits(184 * MIN + 120 * MIN);
  assert.deepEqual(g.map((h) => h.level + ":" + h.exhausted + ":" + h.reminds), ["group:true:2"], "改落一次 group, 标 exhausted");
  daemonRow(s, groupSysOf(B.id), 305 * MIN, ask.id);
  prog(s, ask, 310); // 又一句 progress 把 last 往后推, 但 group 去重按锚点: 不再落第二行
  assert.deepEqual(hits(310 * MIN + 999 * MIN), [], "到上限后只落一次 (progress 不重开)");
  // 实质行 (提问者补充 / holder 的 need) 重置锚点: 又从 remindMin 起算
  say(s, { author: A, kind: "say", re: [ask.id], text: "换个方向" }, { now: 400 * MIN });
  assert.deepEqual(levels(s, 459 * MIN), []);
  assert.deepEqual(levels(s, 460 * MIN), ["2:remind"], "锚点重置 → 第 1 次间隔 = remindMin");
}
// 配置: backoff 1 = 不退避; maxReminds 0 = 不设上限; backoff 3 = 60→180
{
  const { s, ask } = mk();
  daemonRow(s, "overdue-remind", 61 * MIN, ask.id, [B]);
  prog(s, ask, 62);
  daemonRow(s, "overdue-remind", 123 * MIN, ask.id, [B]);
  prog(s, ask, 124);
  assert.deepEqual(levels(s, 124 * MIN + 60 * MIN, { ...O, backoff: 1, maxReminds: 0 }), ["2:remind"], "backoff 1 + maxReminds 0 = 老行为: 每次 progress 后 remindMin 再催");
  assert.deepEqual(levels(s, 124 * MIN + 60 * MIN, { ...O, backoff: 1 }), ["2:group"], "backoff 1 但 maxReminds 2: 已催 2 次 → 不再 remind, 改落 group (min(groupMs, 下次间隔 60))");
  assert.deepEqual(levels(s, 124 * MIN + 540 * MIN, { ...O, backoff: 3, maxReminds: 0 }), ["2:remind"], "maxReminds 0: 无上限, backoff 3 的第 3 次间隔 = 540");
  assert.deepEqual(levels(s, 124 * MIN + 539 * MIN, { ...O, backoff: 3, maxReminds: 0 }), [], "还差 1 分钟 (60×3²=540)");
}
// daemon 扫描: 催满 maxReminds 次后落一行「球可能不在 .b 手里」(非绑定 room 同样转 home 群), 不唤醒
{
  const r = "adhoc:bk";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", to: [B], text: "退避账" });
  assert.ok(k.ok);
  const kid = k.ok ? k.row.id : "";
  const sc = mkScan({ remindMin: 3 });
  let pn = 0; // 同作者同正文会被 judge 判重, 每句不同
  const progress = () => hub.append(r, { author: B, kind: "reply", re: [kid], status: "progress", statusGiven: true, text: "做着 " + ++pn });
  const homeBefore = store.get("chat:wrG")!.msgs.filter((m) => m.sys === "overdue-group").length;
  clock += 3 * MIN; assert.equal((await sc.scan()).remind, 1, "第 1 次: remindMin");
  progress(); clock += 5 * MIN; assert.equal((await sc.scan()).remind, 0, "第 2 次间隔翻倍 (6), 5 分钟不到");
  clock += 1 * MIN; assert.equal((await sc.scan()).remind, 1, "第 2 次: 6 分钟");
  progress(); clock += 11 * MIN; assert.deepEqual(await sc.scan(), Z, "已催 2 次: 不再 remind, group 也还没到 min(120, 12)");
  clock += 1 * MIN;
  assert.deepEqual(await sc.scan(), { ...Z, group: 1, mirrored: 1 });
  const gx = store.get(r)!.msgs.find((m) => m.sys?.startsWith("overdue-group") && m.text.includes("球可能不在"))!;
  assert.match(gx.text, /球可能不在 \.b 手里: .* 已提醒 2 次, 每次只回了 progress/);
  assert.deepEqual(gx.wake, [], "不唤醒 holder");
  assert.equal(store.get("chat:wrG")!.msgs.filter((m) => m.sys === "overdue-group").length, homeBefore + 1, "转 home 群让人看见");
  progress(); clock += 999 * MIN;
  await sc.scan(); // 别的 room 的老账也会在这么久后落自己的行, 只看本 room
  assert.equal(remindsIn(r), 2, "再久也不再 remind");
  assert.equal(store.get(r)!.msgs.filter((m) => m.sys?.startsWith("overdue-group")).length, 1, "到上限只落一次 group");
}
// P0-2: 处理人与提问者都没有 home 群 (目标不在任何已建账本的绑定 room) 时, 非绑定 room 的
// 逾期升级回落 cfg.defaultChat —— 否则人永远看不见。
{
  const X = W(uid(7)), Y = W(uid(8));
  const r = "adhoc:fb";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: X, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: Y, ord: 2, via: "spawn", by: X },
  ]);
  const localNames: Record<string, { target: string; name: string }> = {
    [X.id]: { target: "chat:wrNoHome#x", name: "x" },
    [Y.id]: { target: "chat:wrNoHome#y", name: "y" },
  };
  const localName = (w: Who): string => (w.kind === "wizard" ? "." + (localNames[w.id]?.name ?? w.id) : w.id);
  const a = hub.append(r, { author: X, kind: "ask", to: [Y], text: "没人可见的活" });
  assert.ok(a.ok);
  clock = a.row.at + 61 * MIN;
  const local = createOverdueScan({
    log, now: () => clock, thresholds: () => ({ remindMin: 60, groupMin: 120 }), rooms: () => [r],
    stateOf: (id) => store.get(id),
    append: (id, d, extra) => hub.append(id, d, extra),
    wizardOf: (u) => localNames[u],
    nameOf: localName, roomLabel: (id) => id,
    defaultChat: () => "chat:wrG",
  });
  assert.deepEqual(await local.scan(), { remind: 1, group: 0, mirrored: 0 }, "先 remind");
  const trig = store.get(r)!.msgs.find((m) => m.sys === "overdue-remind")!;
  store.append(r, [{ op: "seen", at: clock, room: r, who: Y, seq: trig.seq }]);
  clock = a.row.at + 121 * MIN;
  const out = await local.scan();
  assert.deepEqual(out, { remind: 0, group: 1, mirrored: 1 });
  const home = store.get("chat:wrG")!.msgs.filter((m) => m.sys === "overdue-group" && m.text.includes("在 adhoc:fb)"));
  assert.equal(home.length, 1, "回落默认聊天 (绑定的 home 群) 让人看见");
  assert.match(home[0]!.text, /\.y 名下/);
}
// 人名下的 duty (daemon): 每行都是不唤醒的 system 行, 标「第 k 次」; 非绑定 room 每次都转 home 群;
// 到 humanMaxReminds (缺省 3) 后不再提醒; 人回话关账
{
  const r = "adhoc:human";
  const Hu = H("user:u9");
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: Hu, ord: 2, via: "invite", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", origin: "tool", to: [Hu], text: "请人确认" });
  assert.ok(k.ok);
  const kid = k.ok ? k.row.id : "";
  const at0 = k.ok ? k.row.at : clock;
  const rows = (): MsgRow[] => store.get(r)!.msgs.filter((m) => (m.re ?? []).includes(kid));
  const homeRows = (): MsgRow[] => store.get("chat:wrG")!.msgs.filter((m) => m.text.includes(kid) && m.sys === "overdue-group");
  const sc = mkScan();
  clock = at0 + 121 * MIN;
  await sc.scan();
  assert.equal(rows().length, 1, "第 1 次");
  assert.match(rows()[0]!.text, /第 1 次提醒/);
  assert.deepEqual(rows()[0]!.wake, [], "不唤醒谁");
  assert.equal(homeRows().length, 1, "非绑定 room 转 home 群");
  clock = at0 + 361 * MIN;
  await sc.scan();
  assert.equal(rows().length, 2, "第 2 次 (距第 1 条 120×2 分钟)");
  assert.match(rows()[1]!.text, /第 2 次提醒/);
  clock = at0 + 840 * MIN;
  await sc.scan();
  assert.equal(rows().length, 2, "第 3 次还没到 (361 + 120×4 = 841)");
  clock = at0 + 841 * MIN;
  await sc.scan();
  assert.equal(rows().length, 3, "第 3 次 = 缺省上限");
  assert.match(rows()[2]!.text, /这是最后一次提醒/);
  clock = at0 + 9999 * MIN;
  await sc.scan();
  assert.equal(rows().length, 3, "到上限后不再提醒");
  assert.equal(homeRows().length, 3, "home 群同样最多 3 行");
  // 人回话 (关账), 之后不再有任何行
  hub.append(r, { author: Hu, kind: "say", origin: "inbound", text: "收到, 我确认" });
  const n2 = rows().length;
  clock += 9999 * MIN;
  await sc.scan();
  assert.equal(rows().length, n2, "关账后不再提醒");
}

// 僵尸账升级 (daemon): 普通 group 之后空闲满 zombieMin 再落一行 sys overdue-zombie@<uid>, 不唤醒
{
  const r = "adhoc:zombie";
  store.ensure(r, { at: 1, kind: "adhoc", by: DAEMON });
  hub.write(r, [
    { op: "join", at: 1, room: r, who: A, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: r, who: B, ord: 2, via: "spawn", by: A },
  ]);
  const k = hub.append(r, { author: A, kind: "ask", to: [B], text: "僵尸" });
  assert.ok(k.ok);
  const kid = k.ok ? k.row.id : "";
  const base = k.ok ? k.row.at : clock;
  const local = createOverdueScan({
    log, now: () => clock, thresholds: () => ({ remindMin: 60, groupMin: 120, zombieMin: 1440 }), rooms: () => [r],
    stateOf: (id) => store.get(id), append: (id, d, extra) => hub.append(id, d, extra), wizardOf: (u) => names[u], nameOf, roomLabel: (id) => id,
  });
  clock = base + 61 * MIN;
  await local.scan();
  const rem = store.get(r)!.msgs.find((m) => m.sys === "overdue-remind")!;
  assert.ok(rem);
  store.append(r, [{ op: "seen", at: clock, room: r, who: B, seq: rem.seq }]);
  clock = base + 121 * MIN;
  await local.scan();
  assert.equal(store.get(r)!.msgs.filter((m) => m.sys?.startsWith("overdue-group")).length, 1, "先普通 group");
  clock = base + 1440 * MIN;
  const out = await local.scan();
  assert.equal(out.group, 1, "满 zombieMin 落一行");
  const z = store.get(r)!.msgs.find((m) => m.sys === zombieSysOf(B.id))!;
  assert.ok(z, "sys overdue-zombie@<uid>");
  assert.equal(z.kind, "system");
  assert.match(z.text, /疑似僵尸账/);
  assert.deepEqual(z.wake, [], "不唤醒谁");
  assert.ok(store.get(r)!.msgs.some((m) => m.sys?.startsWith("overdue-group@") && (m.re ?? []).includes(kid)), "普通 group 行先落过");
  clock = base + 1440 * MIN + 60 * MIN;
  assert.equal((await local.scan()).group, 0, "同一间隔内不重复");
}

console.log("room-overdue ok");
