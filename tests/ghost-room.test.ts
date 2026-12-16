// 误生引导幽灵房自愈 (daemon/ghost-room.ts): 配对落定后把 chat:<opk…> kind=wecom-group 的 guide 房
// 收掉 —— 配对条目标 ghost、未决 duty 静默 canceled、guide 离群、引导会话/身份收掉、在途引导清掉;
// 非幽灵 (没 guide / 已绑 / 非群 kind) 不动。
import assert from "node:assert/strict";
import { DAEMON, applyOp, judge, openDuties, whoKey, type Draft, type JudgeCtx, type RoomOp, type RoomState, type Verdict } from "../shared/room.js";
import { roomKindOf } from "../shared/room-view.js";
import { GHOST_HEAL_TEXT, healGhostRoom } from "../daemon/ghost-room.js";
import { H, W, room, say, uid } from "./room-fixture.js";

const G = W(uid(7));
const T = H("u1");
const GUIDE_TARGET = "chat:opkGhost#guide";

const setup = (base = "chat:opkGhost") => {
  const s = room(base, [G, T]);
  const q = say(s, { author: T, kind: "say", origin: "inbound", text: "帮我看下" }, { now: 1_000 });
  say(s, { author: G, kind: "reply", status: "need", statusGiven: true, re: [q.id], text: "给个目录?" }, { now: 1_100 });
  const states = new Map<string, RoomState>([[base, s]]);
  let clock = 2_000;
  const marked: string[] = [], finished: string[] = [], reaped: string[] = [], logs: string[] = [];
  const deps = {
    roomOf: (id: string) => states.get(id),
    roomOfSource: (_src: string) => undefined as string | undefined,
    roomKindOf,
    guideOf: (b: string) => (b === base ? GUIDE_TARGET : ""),
    guideUidOf: (t: string) => (t === GUIDE_TARGET ? G.id : undefined),
    write: (id: string, ops: readonly RoomOp[]) => { for (const op of ops) applyOp(states.get(id)!, op); },
    append: (id: string, d: Draft, extra: Partial<JudgeCtx> = {}): Verdict => {
      const st = states.get(id)!;
      const v = judge(st, d, { now: clock, ...extra });
      if (v.ok && !v.duplicate) applyOp(st, v.row);
      return v;
    },
    markGhostPair: (b: string) => { marked.push(b); },
    finishOnboarding: (b: string) => { finished.push(b); },
    reapGuide: (t: string) => { reaped.push(t); },
    now: () => clock,
    log: (_i: Record<string, unknown>, msg: string) => { logs.push(msg); },
  };
  return { s, states, deps, marked, finished, reaped, logs, base };
};

// ① 幽灵房: 收掉
{
  const { s, deps, marked, finished, reaped, base } = setup();
  assert.equal(openDuties(s).length, 2, "前提: 两条未决 duty (host 槽位 + 人名的 need)");
  assert.equal(healGhostRoom(base, deps), true);
  assert.deepEqual(marked, [base], "配对条目标 ghost (路由不再落残留 room)");
  assert.equal(openDuties(s).length, 0, "未决 duty 全部关掉");
  const closes = s.msgs.filter((m) => m.sys === "ghost-heal");
  assert.equal(closes.length, 2);
  assert.ok(closes.every((m) => m.author.kind === DAEMON.kind && m.kind === "reply" && m.status === "canceled"));
  assert.ok(closes.every((m) => m.wake.length === 0), "静默关账: 不唤醒任何人");
  assert.ok(closes.every((m) => m.text === GHOST_HEAL_TEXT));
  assert.equal(s.members.has(whoKey(G)), false, "引导离群");
  assert.deepEqual(finished, [base], "在途引导状态清掉");
  assert.deepEqual(reaped, [GUIDE_TARGET], "引导会话/身份收掉");
  assert.equal(healGhostRoom(base, deps), false, "幂等: 已无 guide 成员/不再重复");
}

// ② 非幽灵: 没 guide / 源已绑 / 非 wecom-group / 非 chat: → 不动
{
  const a = setup();
  assert.equal(healGhostRoom(a.base, { ...a.deps, guideOf: () => "" }), false, "没有引导化身 = 存量帖子 room, 不动");
  assert.deepEqual(a.marked, []);
  const b = setup();
  assert.equal(healGhostRoom(b.base, { ...b.deps, roomOfSource: () => "chat:wrTarget" }), false, "源已绑进别的 room: 不动");
  assert.deepEqual(b.marked, []);
  const c = setup("chat:topicX");
  applyOp(c.s, { op: "open", at: 1, room: "chat:topicX", kind: "topic-post", by: DAEMON });
  assert.equal(healGhostRoom("chat:topicX", c.deps), false, "kind 不是 wecom-group: 不动");
  assert.equal(healGhostRoom("user:u1", a.deps), false, "非 chat: 不动");
}

console.log("ghost-room ok");
