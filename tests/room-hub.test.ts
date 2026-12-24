// room-hub: append → 落盘 → 镜像 / 唤醒泵 (游标重算, 不确定不推游标) / interrupt 先 Esc / F-1 提醒与升级。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRoomStore } from "../daemon/rooms.js";
import { createRoomHub, type PasteResult } from "../daemon/room-hub.js";
import { DAEMON, openDuties, type MsgRow, type Who } from "../shared/room.js";
import { uid } from "./room-fixture.js";

const dir = mkdtempSync(join(tmpdir(), "room-hub-"));
const store = openRoomStore(dir);
const A = uid(1), B = uid(2);
const wiz: Record<string, { target: string; name: string; parentUid?: string }> = {
  [A]: { target: "chat:wrG", name: "steward" },
  [B]: { target: "chat:wrG#b", name: "b", parentUid: A },
};
const pasted: Array<{ target: string; text: string }> = [];
const mirrored: Array<{ row: MsgRow; cover?: string }> = [];
const escs: string[] = [];
let busy = new Set<string>();
let keepBusyAfterEsc = false;
// 有活 pane 的 target; 不在 = 冷 (reload 后没重挂 / pane 已死)
let livePanes = new Set<string>(["chat:wrG", "chat:wrG#b"]);
let next: PasteResult = "ok";
let nowMs = 10_000;
const activeMs = new Map<string, number>();
// P0-1: 判忙升级前的「真在干活」判据 (测里直接控制)
const inFlightTargets = new Set<string>();
const inApprovalTargets = new Set<string>();
const hub = createRoomHub({
  store, now: () => nowMs,
  wizardOf: (u) => wiz[u],
  nameOf: (w: Who) => (w.kind === "wizard" ? "." + (wiz[w.id]?.name ?? w.id) : w.id),
  roomLabel: (r) => r,
  mirror: async (row, cover) => { mirrored.push({ row, cover: cover?.id }); },
  live: async (t) => livePanes.has(t),
  idle: async (t) => !busy.has(t),
  activeAt: (t) => activeMs.get(t) ?? 0,
  inFlight: (t) => inFlightTargets.has(t),
  inApproval: (t) => inApprovalTargets.has(t),
  interrupt: async (t) => { escs.push(t); if (!keepBusyAfterEsc) busy.delete(t); },
  paste: async (target, text) => { pasted.push({ target, text }); return next; },
});
const room = "chat:wrG";
store.ensure(room, { at: 1, kind: "wecom-group", by: DAEMON });
hub.write(room, [
  { op: "join", at: 1, room, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
  { op: "join", at: 2, room, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
]);
const human: Who = { kind: "human", id: "T1" };
const settle = () => hub.pump();

// 人话没点名 → 唤醒 host; inbound 不回镜; 投递成功推游标
{
  const v = hub.append(room, { author: human, kind: "say", origin: "inbound", text: "在吗", bubble: { stream: "s1", expires: 9e12 } });
  assert.ok(v.ok);
  await settle();
  assert.equal(pasted.length, 1);
  assert.equal(pasted[0]!.target, "chat:wrG");
  assert.match(pasted[0]!.text, /在吗/);
  assert.match(pasted[0]!.text, /你要交代/);
  assert.equal(mirrored.length, 0);
  assert.equal(store.get(room)!.members.get("wizard:" + A)!.seen, store.get(room)!.seq);
  await settle();
  assert.equal(pasted.length, 1, "游标推进后不重投");
  assert.equal(hub.defaultRoom(A).room, room);
  assert.equal(hub.defaultFor(A), (v.ok && v.row.id)!, "defaultFor: 本轮唤醒它、仍持有未关的唯一一条 → 它的 msg id");
  // 交代: 第一条 reply 覆盖占位气泡并镜像
  const hm = (v.ok && v.row.id)!;
  const r = hub.append(room, { author: { kind: "wizard", id: A }, kind: "reply", origin: "tool", re: [hm], text: "在的" });
  assert.ok(r.ok && r.row.status === "done");
  assert.equal(mirrored.at(-1)!.cover, hm);
  assert.equal(hub.defaultFor(A), undefined, "defaultFor: 唯一那条已交代关账 → 零条 → undefined");
  assert.equal(hub.defaultFor(B), undefined, "defaultFor: 没被唤醒过的人 → undefined");
}
// 不确定投递 → 不推游标, 重投标「可能已读过」
{
  next = "uncertain";
  hub.append(room, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: B }], text: "看下日志" });
  await settle();
  const before = pasted.length;
  next = "ok";
  await settle();
  assert.equal(pasted.length, before + 1);
  assert.match(pasted.at(-1)!.text, /可能有你已读过的/);
  assert.match(pasted.at(-1)!.text, /看下日志/);
}
// interrupt: 对方忙 → 先 Esc 再投; 不带 interrupt 时忙就等
{
  await hub.onIdle(A); // 轮终: 清掉 A 本轮的 turn 状态
  busy = new Set(["chat:wrG#b"]);
  hub.append(room, { author: { kind: "wizard", id: A }, kind: "say", origin: "tool", to: [{ kind: "wizard", id: B }], text: "普通" });
  const n0 = pasted.length;
  await settle();
  assert.equal(pasted.length, n0, "忙且没 interrupt → 不投");
  hub.append(room, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: B }], text: "停一下", interrupt: true });
  await settle();
  assert.deepEqual(escs, ["chat:wrG#b"]);
  assert.match(pasted.at(-1)!.text, /停一下/);
  assert.match(pasted.at(-1)!.text, /普通/, "被压着的那条随游标一起补上");
}
// 冷目标 (没有活 pane) 不算忙: 照常投 —— injectText 会为它重生, 不能等到一个不会出现的 idle
{
  livePanes.delete("chat:wrG#b");
  busy = new Set(["chat:wrG#b"]);
  const n0 = pasted.length;
  hub.append(room, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: B }], text: "冷会话也要收到" });
  await settle();
  assert.equal(pasted.length, n0 + 1);
  assert.match(pasted.at(-1)!.text, /冷会话也要收到/);
  assert.equal(escs.length, 1, "冷目标没有可打断的 pane, 不按 Esc");
  livePanes = new Set(["chat:wrG", "chat:wrG#b"]);
  busy = new Set();
}
// F-1: 一轮结束未交代 → 当轮提醒一次; 再闲 → 给提问者写系统行 (镜像进群), 只写一次
{
  const owedBefore = openDuties(store.get(room)!).filter((d) => d.slot === "wizard:" + B).length;
  assert.ok(owedBefore >= 1);
  const n0 = pasted.length;
  await hub.onIdle(B);
  assert.equal(pasted.length, n0 + 1);
  assert.match(pasted.at(-1)!.text, /还没交代/);
  await hub.onIdle(B);
  const sys = store.get(room)!.msgs.filter((m) => m.sys === "undelivered");
  assert.ok(sys.length >= 1);
  assert.equal(mirrored.some((m) => m.row.sys === "undelivered"), true);
  await hub.onIdle(B);
  assert.equal(store.get(room)!.msgs.filter((m) => m.sys === "undelivered").length, sys.length, "升级只写一次");
}
// F-1 话术与收账 / 一次唤醒的合并投递
// (原 idle-nudge / strict-delivery-nudge / strict-obligation 的有界追问 + merged-envelope 的合并注入)
{
  const room2 = "chat:wrH";
  store.ensure(room2, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(room2, [{ op: "join", at: 1, room: room2, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON }]);
  // 人连发两句 (都没点名) → 合并成一次注入, 两句都在, 一条 paste
  const h1 = hub.append(room2, { author: human, kind: "say", origin: "inbound", text: "第一句" });
  const h2 = hub.append(room2, { author: human, kind: "say", origin: "inbound", text: "第二句" });
  const n0 = pasted.length;
  await settle();
  assert.equal(pasted.length, n0 + 1, "两句未读合并成一条注入");
  assert.match(pasted.at(-1)!.text, /第一句/);
  assert.match(pasted.at(-1)!.text, /第二句/);
  assert.ok(h1.ok && h2.ok);
  // 当轮提醒: 点名要交代的 msg + chat_reply 出路 + 不用答记 passed
  const reminded = pasted.length;
  await hub.onIdle(A);
  assert.equal(pasted.length, reminded + 1, "闲下来提醒恰好一次");
  const note = pasted.at(-1)!.text;
  assert.ok(note.includes(h1.row.id) && note.includes(h2.row.id), "提醒点名欠着的 msg id: " + note);
  assert.match(note, /chat_reply/);
  assert.match(note, /passed/);
  // 交代了就收账: 再闲不提醒、也不给提问者写系统行
  hub.append(room2, { author: { kind: "wizard", id: A }, kind: "reply", origin: "tool", re: [h1.row.id], text: "一" });
  hub.append(room2, { author: { kind: "wizard", id: A }, kind: "reply", origin: "tool", re: [h2.row.id], text: "二" });
  await settle();
  const n1 = pasted.length;
  await hub.onIdle(A);
  assert.equal(pasted.length, n1, "交代后不再提醒");
  assert.equal(store.get(room2)!.msgs.filter((m) => m.sys === "undelivered").length, 0, "也不写 undelivered 系统行");
}
// progress / need 也算交代: duty 仍开着, 但之后的轮终不提醒、不写系统行 (管家误报「被提醒后仍没有交代」)
{
  const room3 = "chat:wrP";
  store.ensure(room3, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(room3, [{ op: "join", at: 1, room: room3, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON }]);
  const ask = hub.append(room3, { author: human, kind: "say", origin: "inbound", text: "做 8 件事" });
  assert.ok(ask.ok);
  await settle();
  const pr = hub.append(room3, { author: { kind: "wizard", id: A }, kind: "reply", origin: "tool", re: [ask.row.id], text: "转给同伴在做", status: "progress", statusGiven: true });
  assert.ok(pr.ok && pr.row.status === "progress");
  const n0 = pasted.length;
  await hub.onIdle(A); // 当轮
  await hub.onIdle(A); // 下一轮 (别的事唤醒它, 没再碰这件)
  await hub.onIdle(A);
  assert.equal(pasted.filter((x, i) => i >= n0 && x.text.includes(ask.row.id)).length, 0, "progress 之后不提醒");
  assert.equal(store.get(room3)!.msgs.filter((m) => m.sys === "undelivered").length, 0, "progress 之后不写系统行");
  assert.equal(openDuties(store.get(room3)!).filter((d) => d.msg === ask.row.id).length, 1, "duty 仍开着");
  // need → 人补答再唤醒 → 这一轮没交代 → 照常提醒一次, 再闲写系统行
  hub.append(room3, { author: { kind: "wizard", id: A }, kind: "reply", origin: "tool", re: [ask.row.id], text: "第 3 项要哪个分支?", status: "need", statusGiven: true });
  await hub.onIdle(A);
  assert.equal(pasted.length, n0, "need 当轮也算交代");
  hub.append(room3, { author: human, kind: "say", origin: "inbound", re: [ask.row.id], to: [{ kind: "wizard", id: A }], text: "v3" });
  await settle();
  const n1 = pasted.length;
  assert.ok(n1 > n0, "补答唤醒了它");
  await hub.onIdle(A);
  assert.equal(pasted.length, n1 + 1);
  assert.ok(pasted.at(-1)!.text.includes(ask.row.id) && /还没交代/.test(pasted.at(-1)!.text), "补答后没交代 → 重新提醒");
  await hub.onIdle(A);
  assert.equal(store.get(room3)!.msgs.filter((m) => m.sys === "undelivered" && (m.re ?? []).includes(ask.row.id)).length, 1, "再闲写系统行");
  // 真正 done 照常关账
  const done = hub.append(room3, { author: { kind: "wizard", id: A }, kind: "reply", origin: "tool", re: [ask.row.id], text: "8 件都完了" });
  assert.ok(done.ok && done.row.status === "done");
  assert.equal(openDuties(store.get(room3)!).filter((d) => d.msg === ask.row.id).length, 0);
}
// defaultFor: 一轮里同时被两条 duty 唤醒 → 有歧义 → undefined; overdue-remind 的 trigger (re 指向 duty) 算唤醒
{
  await hub.onIdle(A); // 清掉上一轮
  const roomF = "chat:wrF";
  store.ensure(roomF, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(roomF, [
    { op: "join", at: 1, room: roomF, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: roomF, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
  ]);
  const ask1 = hub.append(roomF, { author: { kind: "wizard", id: B }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: A }], text: "一" });
  await settle();
  const ask2 = hub.append(roomF, { author: { kind: "wizard", id: B }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: A }], text: "二" });
  assert.ok(ask1.ok && ask2.ok);
  await settle();
  assert.equal(hub.defaultFor(A), undefined, "同一轮两条 duty → 多条有歧义, 不猜");
  hub.append(roomF, { author: { kind: "wizard", id: A }, kind: "reply", origin: "tool", re: [ask2.ok ? ask2.row.id : ""], text: "二好了" });
  assert.equal(hub.defaultFor(A), ask1.ok ? ask1.row.id : "", "关掉一条后剩唯一一条");
  // 轮终清空; 之后 overdue-remind 的 trigger (re 指向 ask1) 再唤醒它 → 仍归到 ask1
  await hub.onIdle(A);
  assert.equal(hub.defaultFor(A), undefined, "轮终后没有「本轮」");
  hub.append(roomF, { author: DAEMON, kind: "trigger", origin: "daemon", sys: "overdue-remind", to: [{ kind: "wizard", id: A }], re: [ask1.ok ? ask1.row.id : ""], text: "[agentteam] 逾期" }, { budget: Number.MAX_SAFE_INTEGER });
  await settle();
  assert.equal(hub.defaultFor(A), ask1.ok ? ask1.row.id : "", "trigger 行的 re 指向 duty 也算唤醒它的那一条");
  await hub.onIdle(A);
}
// resolveFor: 显式 for 指向已关账 / 根本不存在的 duty → 当没给 (回落到本轮唤醒的那一条); 指向别处还开着的 → 照用
{
  const roomX = "chat:wrX";
  store.ensure(roomX, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(roomX, [
    { op: "join", at: 1, room: roomX, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: roomX, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
  ]);
  const old = hub.append(roomX, { author: { kind: "wizard", id: B }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: A }], text: "旧的" });
  assert.ok(old.ok);
  await settle();
  hub.append(roomX, { author: { kind: "wizard", id: A }, kind: "reply", origin: "tool", re: [old.ok ? old.row.id : ""], text: "旧的完了" });
  await hub.onIdle(A);
  const fresh = hub.append(roomX, { author: { kind: "wizard", id: B }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: A }], text: "新的" });
  assert.ok(fresh.ok);
  await settle();
  const freshId = fresh.ok ? fresh.row.id : "";
  assert.equal(hub.defaultFor(A), freshId);
  assert.equal(hub.resolveFor(A, old.ok ? old.row.id : ""), freshId, "显式 for 已关账 → 回落到本轮唤醒的那一条 (血缘不挂在死 id 上)");
  assert.equal(hub.resolveFor(A, "9f9f9f9f.1"), freshId, "不存在的 for 同样回落");
  assert.equal(hub.resolveFor(A, freshId), freshId, "指向还开着的那条 duty → 照用");
  await hub.onIdle(A);
}
// defaultFor 传递 (P1a): 本轮唤醒 lead 的是它所派子件 C 的 reply、C.for = D、D 仍由 lead 持有且开着 → D 进候选;
// resolveFor (P1b): 显式 for 指向「自己问出去的件」(线程语义) 按没给处理, 回落 defaultFor, 回包带 note
{
  const roomT = "chat:wrT";
  store.ensure(roomT, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(roomT, [
    { op: "join", at: 1, room: roomT, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: roomT, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
  ]);
  const D = hub.append(roomT, { author: { kind: "wizard", id: B }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: A }], text: "整件活 D" });
  assert.ok(D.ok);
  const dId = D.ok ? D.row.id : "";
  await settle();
  assert.equal(hub.defaultFor(A), dId, "直接被 D 唤醒 → D");
  await hub.onIdle(A);
  // A 派子件 C (for=D), B 交代 → A 被 C 的 reply 唤醒; 这一轮没有 D 自己被点名
  const C = hub.append(roomT, { author: { kind: "wizard", id: A }, kind: "task", origin: "tool", to: [{ kind: "wizard", id: B }], for: dId, text: "子件 C" });
  assert.ok(C.ok);
  const cId = C.ok ? C.row.id : "";
  await settle();
  hub.append(roomT, { author: { kind: "wizard", id: B }, kind: "reply", origin: "tool", re: [cId], status: "need", statusGiven: true, text: "C 要你补一个信息" });
  await settle();
  assert.equal(hub.defaultFor(A), dId, "被子件 C 的 reply 唤醒 → 传递到 C.for = D (仍由 A 持有且开着)");
  assert.equal(hub.resolveFor(A, undefined), dId);
  // 线程式 for: 指向自己问出去的 C (持有者是 B) → 按没给处理, 回落 D, 带 note
  const th = hub.resolveForEx(A, cId);
  assert.equal(th.for, dId, "for=自己问出去的件 → 回落 defaultFor");
  assert.match(th.note ?? "", /自己问出去的件/);
  assert.equal(hub.resolveFor(A, cId), dId);
  assert.equal(hub.resolveForEx(A, dId).note, undefined, "指向自己持有的开着的 duty → 照用, 无 note");
  assert.equal(hub.resolveForEx(A, dId).for, dId);
  // B 看 D: D 是 B 问给 A 的 (B 是 asker 不是 holder) → 同样是线程式; B 本轮唤醒的 C 才是它持有的
  assert.equal(hub.resolveFor(B, dId), cId, "B 把 for 指向自己问出去的 D → 回落到本轮唤醒它的 C");
  // C 关账、D 仍开着: 子件 done 唤醒 A 时仍传递到 D
  await hub.onIdle(A);
  hub.append(roomT, { author: { kind: "wizard", id: B }, kind: "reply", origin: "tool", re: [cId], text: "C 完了" });
  await settle();
  assert.equal(hub.defaultFor(A), dId, "子件 done 的 reply 唤醒 → 仍传递到 D");
  // 歧义: A 同时持有两条被唤醒 → 不猜
  const D2 = hub.append(roomT, { author: { kind: "wizard", id: B }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: A }], text: "另一件 D2" });
  assert.ok(D2.ok);
  await settle();
  assert.equal(hub.defaultFor(A), undefined, "传递出 D、直接唤醒 D2 → 两条, 有歧义留空");
  await hub.onIdle(A);
  await hub.onIdle(B);
}
// 绑定 room 里同伴的 done 回复人已经看见: 向人关账的「你要交代」点明这一点, 不让 host 复述
{
  const roomR = "chat:wrR";
  store.ensure(roomR, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(roomR, [
    { op: "join", at: 1, room: roomR, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: roomR, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
  ]);
  const h = hub.append(roomR, { author: human, kind: "say", origin: "inbound", text: "为什么 X 不对" });
  assert.ok(h.ok);
  await settle();
  assert.ok(!pasted.at(-1)!.text.includes("别再复述"), "只有人话那一轮: 没有同伴发言, 不挂不复述提示");
  const ask = hub.append(roomR, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: B }], text: "查一下 X" });
  assert.ok(ask.ok);
  const rep = hub.append(roomR, { author: { kind: "wizard", id: B }, kind: "reply", origin: "tool", re: [ask.row.id], text: "原因是 Y" });
  assert.ok(rep.ok && rep.row.status === "done");
  await settle();
  const note = pasted.at(-1)!.text;
  assert.match(note, /原因是 Y/, "同伴的回复照常列给 host 读");
  assert.match(note, /人已经在群里看过上面 \.b 的发言/, "提示: 同伴这一行真的进了群, 人已经看见");
  assert.match(note, /它说过的别再复述/, "提示: 关账不许复述同伴的话");
  assert.ok(
    openDuties(store.get(roomR)!).some((d) => d.msg === h.row.id && d.asker.kind === "human"),
    "human 那条 duty 还开着 —— 提示正是给这一轮向人交代用的",
  );
}
// pane 不在了 (会话 / 绑定还在) → 看门狗写的 sys:"pane-revive" trigger 照样唤醒: 冷的不算忙,
// 直接贴 (injectText 探活 gone 后 --resume 重建 pane), 手上的 duty 照常列「你要交代」且不关账。
{
  const roomP = "chat:wrP";
  store.ensure(roomP, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(roomP, [{ op: "join", at: 1, room: roomP, who: { kind: "wizard", id: B }, ord: 1, via: "founder", by: DAEMON }]);
  busy = new Set();
  const ask = hub.append(roomP, { author: human, kind: "ask", origin: "inbound", to: [{ kind: "wizard", id: B }], text: "把日志看完" });
  assert.ok(ask.ok);
  await settle();
  assert.equal(pasted.at(-1)!.target, "chat:wrG#b");
  const msg = ask.row.id;
  livePanes.delete("chat:wrG#b"); // pane 死了; 绑定 / 会话还在
  hub.append(roomP, {
    author: DAEMON, kind: "trigger", origin: "daemon", sys: "pane-revive",
    to: [{ kind: "wizard", id: B }], re: [msg], text: "[agentteam] 你的 pane 不在了 (两次扫描确认) —— 正在重建 pane (第 1 次)",
  }, { budget: Number.MAX_SAFE_INTEGER });
  await settle();
  const t = pasted.at(-1)!.text;
  assert.match(t, /正在重建 pane \(第 1 次\)/, "重建行照常投递 (没有活 pane ≠ 忙, 不等 idle)");
  assert.match(t, /你要交代/, "手上有 duty: 注入里点明要交代的那条");
  assert.ok(openDuties(store.get(roomP)!).some((d) => d.msg === msg), "duty 仍开着 (重建不关账)");
  livePanes.add("chat:wrG#b");
}
// 判忙升级带 transcript 进度判据: 忙但 transcript 仍在前进 → 一直等, 不告警不 Esc;
// 进度冻结 ≥ 5 分钟 → 走原升级路径 (告警行 + 强制 Esc 后投递)。
{
  const roomB = "chat:wrB";
  store.ensure(roomB, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(roomB, [
    { op: "join", at: 1, room: roomB, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: roomB, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
  ]);
  await hub.onIdle(B);
  const n0 = pasted.length;
  const e0 = escs.length;
  nowMs = 100_000;
  activeMs.set("chat:wrG#b", 1_000);
  busy = new Set(["chat:wrG#b"]);
  hub.append(roomB, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: B }], text: "长活" });
  await settle();
  assert.equal(pasted.length, n0, "忙 → 不投");
  // 每 2 分钟 transcript 前进一次: 判忙远超 5 分钟也不升级
  for (let i = 0; i < 4; i++) {
    nowMs += 120_000;
    activeMs.set("chat:wrG#b", activeMs.get("chat:wrG#b")! + 60_000);
    await settle();
  }
  assert.equal(pasted.length, n0, "transcript 在前进 → 继续等, 不投");
  assert.equal(escs.length, e0, "长回合不被强制 Esc");
  assert.equal(store.get(roomB)!.msgs.filter((m) => m.kind === "system").length, 0, "不写判忙告警行");
  // 进度冻结 ≥ 5 分钟 → 现有升级路径
  nowMs += 5 * 60_000 + 1;
  await settle();
  assert.equal(escs.length, e0 + 1, "真卡住 → 强制 Esc");
  assert.equal(pasted.length, n0 + 1, "Esc 之后投递");
  assert.ok(store.get(roomB)!.msgs.some((m) => m.kind === "system" && /判忙已/.test(m.text ?? "")), "先写告警行");
  activeMs.delete("chat:wrG#b");
  busy = new Set();
  nowMs = 10_000;
}
// P0-1: 判忙升级前的在飞判据 —— transcript 冻结但悬着 tool_use (长工具调用执行中) / 挂着审批卡
// (在等人点) 都不算卡死, 不告警不 Esc; 两者都空才升级。升级后同一 uid 的 Esc 间隔指数退避
// 5 → 10 → 20 → 40 分钟 (投递成功才清零)。
{
  const roomC = "chat:wrC";
  store.ensure(roomC, { at: 1, kind: "wecom-group", by: DAEMON });
  hub.write(roomC, [
    { op: "join", at: 1, room: roomC, who: { kind: "wizard", id: A }, ord: 1, via: "founder", by: DAEMON },
    { op: "join", at: 2, room: roomC, who: { kind: "wizard", id: B }, ord: 2, via: "spawn", by: { kind: "wizard", id: A } },
  ]);
  await hub.onIdle(B);
  const n0 = pasted.length, e0 = escs.length;
  const sysCount = (): number => store.get(roomC)!.msgs.filter((m) => m.kind === "system").length;
  nowMs = 1_000_000;
  activeMs.set("chat:wrG#b", 900_000); // transcript 冻在判忙起点之前: 只看 activeAt 就是卡死
  busy = new Set(["chat:wrG#b"]);
  hub.append(roomC, { author: { kind: "wizard", id: A }, kind: "ask", origin: "tool", to: [{ kind: "wizard", id: B }], text: "长工具" });
  await settle();
  inFlightTargets.add("chat:wrG#b");
  nowMs += 20 * 60_000; // 远超 5 分钟
  await settle();
  assert.equal(escs.length, e0, "悬着 tool_use (长工具调用在跑) → 不 Esc");
  assert.equal(pasted.length, n0, "也不投");
  assert.equal(sysCount(), 0, "不写判忙告警行");
  inFlightTargets.delete("chat:wrG#b");
  inApprovalTargets.add("chat:wrG#b");
  await settle();
  assert.equal(escs.length, e0, "挂着审批卡 (等人在点) → 不 Esc");
  inApprovalTargets.delete("chat:wrG#b");
  // 两者都空 → 升级 (Esc 了但贴不进去: paste 失败, 这一场卡忙没结束)
  keepBusyAfterEsc = true;
  next = "failed";
  await settle();
  assert.equal(escs.length, e0 + 1, "真卡住 (无在飞调用 / 无审批卡) → Esc");
  assert.ok(store.get(roomC)!.msgs.some((m) => m.kind === "system" && /判忙已/.test(m.text ?? "")), "告警行");
  const escsAt = (): number => escs.length;
  nowMs += 5 * 60_000;
  await settle();
  assert.equal(escsAt(), e0 + 1, "第 2 次 Esc 退避到 10 分钟: 5 分钟时不打断");
  nowMs += 5 * 60_000 + 1;
  await settle();
  assert.equal(escsAt(), e0 + 2, "10 分钟到 → 再 Esc");
  nowMs += 10 * 60_000;
  await settle();
  assert.equal(escsAt(), e0 + 2, "第 3 次 Esc 退避到 20 分钟");
  nowMs += 10 * 60_000 + 1;
  await settle();
  assert.equal(escsAt(), e0 + 3, "20 分钟到 → 再 Esc");
  nowMs += 20 * 60_000;
  await settle();
  assert.equal(escsAt(), e0 + 3, "第 4 次 Esc 退避到 40 分钟 (上限)");
  nowMs += 20 * 60_000 + 1;
  await settle();
  assert.equal(escsAt(), e0 + 4, "40 分钟到 → 再 Esc");
  // 投递成功 = 这一场卡忙结束: 退避计数清零, 下次重新从 5 分钟起算
  next = "ok";
  keepBusyAfterEsc = false;
  busy = new Set();
  await settle();
  assert.ok(pasted.length >= n0 + 1);
  assert.ok(pasted.at(-1)!.text.includes("长工具"), "终于投进去");
  activeMs.delete("chat:wrG#b");
  nowMs = 10_000;
}
// 重开 store (模拟 reload): 账本状态一致
{
  const again = openRoomStore(dir);
  assert.equal(again.get(room)!.seq, store.get(room)!.seq);
  assert.equal(again.roomOfMsg(store.get(room)!.msgs[0]!.id), room);
}
console.log("room-hub ok");
