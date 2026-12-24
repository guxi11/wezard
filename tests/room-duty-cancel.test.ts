// room_duty_cancel 的判定: 权限 = 提问者 / host / 人; 条件 = 处理人已 ended 或逾期过 groupMin;
// 处理人是人的 duty 不收。落账 (daemon canceled reply 关账并唤醒提问者) 用 judge 验证一次。
import assert from "node:assert/strict";
import { judgeDutyCancel } from "../daemon/room-duty-cancel.js";
import { judge, type Who } from "../shared/room.js";
import { H, room, say, uid, W } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), C = W(uid(3)), U = H("U1");
const MIN = 60_000;
const T0 = 1_000_000;
const ctx = (ended: string[] = [], groupMin = 120) => ({
  now: T0 + 300 * MIN,
  groupMin,
  remindMin: 60,
  ended: (uid: string) => ended.includes(uid),
});

// ① 提问者收: 处理人逾期过 groupMin → ok; 未过 → 409; 处理人已 ended → 即使刚开也 ok
{
  const s = room("adhoc:c1", [A, B]);
  const old = say(s, { author: A, kind: "ask", to: [B], text: "老的" }, { now: T0 - 300 * MIN });
  const v = judgeDutyCancel(s, old.id, A, ctx());
  assert.ok(v.ok, "逾期 300 分钟 → 提问者可以收");
  assert.equal(v.ok && v.ended, false);
  assert.ok(v.ok && v.idleMs >= 300 * MIN);

  const fresh = say(s, { author: A, kind: "ask", to: [B], text: "新的" }, { now: T0 + 299 * MIN });
  const v2 = judgeDutyCancel(s, fresh.id, A, ctx());
  assert.equal(v2.ok, false);
  assert.equal(!v2.ok && v2.status, 409, "刚开 1 分钟 → 先催");
  assert.match(!v2.ok ? v2.reason : "", /groupMin/);

  const v3 = judgeDutyCancel(s, fresh.id, A, ctx([B.id]));
  assert.ok(v3.ok && v3.ended, "处理人已 ended → 不必等 groupMin");
}

// ② 权限: host 可以, 无关成员 / 别的 room 的 host 不行
{
  const s = room("adhoc:c2", [A, B, C]);
  const d = say(s, { author: A, kind: "task", to: [B], text: "干活" }, { now: T0 - 300 * MIN });
  assert.ok(judgeDutyCancel(s, d.id, A, ctx()).ok, "host (A, ord 1) 可以");
  const v = judgeDutyCancel(s, d.id, C, ctx());
  assert.equal(!v.ok && v.status, 403, "普通成员不是提问者 → 403");
  assert.match(!v.ok ? v.reason : "", /提问者|host/);
  const outsider = W(uid(9));
  const v2 = judgeDutyCancel(s, d.id, outsider, ctx());
  assert.equal(!v2.ok && v2.status, 403);
}

// ③ 处理人是人 → 不收 (要人自己回一句); 已关账 / 不是 ask → 404; 空 id → 400
{
  const s = room("chat:wrC", [A, U]);
  const hd = say(s, { author: A, kind: "ask", to: [U], text: "问人" }, { now: T0 - 300 * MIN });
  const v = judgeDutyCancel(s, hd.id, A, ctx());
  assert.equal(!v.ok && v.status, 409);
  assert.match(!v.ok ? v.reason : "", /处理人是人/);

  const done = say(s, { author: A, kind: "ask", to: [U], text: "问人二" }, { now: T0 - 300 * MIN });
  // 不动它: 找一个已关的
  const s2 = room("adhoc:c3", [A, B]);
  const closed = say(s2, { author: A, kind: "ask", to: [B], text: "已关" });
  say(s2, { author: B, kind: "reply", re: [closed.id], status: "done", statusGiven: true, text: "完了" });
  const v2 = judgeDutyCancel(s2, closed.id, A, ctx());
  assert.equal(!v2.ok && v2.status, 404, "已关账 → 404");
  assert.equal(!judgeDutyCancel(s2, "", A, ctx()).ok, true);
  void done;
}

// ④ groupMin = 0 = 不设这道闸 (只认 endedAt): 刚开也能收
{
  const s = room("adhoc:c4", [A, B]);
  const d = say(s, { author: A, kind: "ask", to: [B], text: "新活" }, { now: T0 + 299 * MIN });
  assert.ok(judgeDutyCancel(s, d.id, A, ctx([], 0)).ok);
}

// ⑤ 落账: daemon 的 canceled reply 过 judge, 关掉 duty 并唤醒提问者
{
  const s = room("adhoc:c5", [A, B]);
  const d = say(s, { author: A, kind: "task", to: [B], text: "整件活" }, { now: T0 - 300 * MIN });
  const decision = judgeDutyCancel(s, d.id, A, ctx([B.id]));
  assert.ok(decision.ok);
  const v = judge(s, {
    author: { kind: "daemon", id: "wezard" }, kind: "reply", re: [d.id], status: "canceled", statusGiven: true,
    sys: "duty-cancel", origin: "daemon", text: "[agentteam] 收掉了这条",
  }, { now: T0 });
  assert.ok(v.ok, "judge 放行 daemon 的 canceled reply");
  assert.deepEqual(v.ok ? v.row.closes : [], [d.id + "@wizard:" + B.id]);
  assert.deepEqual(v.ok ? v.row.wake : [], [A.id], "唤醒提问者");
}

console.log("room-duty-cancel ok");
