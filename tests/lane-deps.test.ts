// 泳道依赖连线 (shared/lane-deps.ts): duty 的 for 血缘 → 泳道间「父账处理人 → 子账处理人」。
// 运行: npx tsx tests/lane-deps.test.ts
import assert from "node:assert/strict";
import { laneDeps } from "../shared/lane-deps.js";
import { room, say, uid, W } from "./room-fixture.js";

const A = W(uid(1)), B = W(uid(2)), C = W(uid(3));
const tgt = (u: string): string | undefined => ({ [A.id]: "ta", [B.id]: "tb", [C.id]: "tc" } as Record<string, string>)[u];
const s = room("adhoc:x", [A, B, C]);
const parent = say(s, { author: A, kind: "ask", to: [B], text: "父账" }, { now: 1000 });
const kid = say(s, { author: B, kind: "ask", to: [C], text: "子账", for: parent.id }, { now: 2000 });
say(s, { author: C, kind: "reply", re: [kid.id], status: "done", statusGiven: true, text: "ok" }, { now: 3000 });
const solo = say(s, { author: A, kind: "ask", to: [C], text: "没有 for" }, { now: 2500 });

{
  const e = laneDeps([s], tgt, 0, 10_000);
  assert.equal(e.length, 1, "只有带 for 且找得到父账的子账成线: " + JSON.stringify(e));
  assert.deepEqual([e[0]!.a, e[0]!.b, e[0]!.t, e[0]!.end, e[0]!.st, e[0]!.msg], ["tb", "tc", 2000, 3000, "done", kid.id], "父账处理人 B → 子账处理人 C, 落在子账开出来的一刻, 带关账时刻与 status");
  assert.ok(!e.some((x) => x.msg === solo.id));
}
assert.equal(laneDeps([s], tgt, 2001, 10_000).length, 0, "子账开账不在窗口内 = 不画");
assert.equal(laneDeps([s], (u) => (u === C.id ? undefined : tgt(u)), 0, 10_000).length, 0, "接活的不在名录 = 不画");
{
  // for 指向别的 room 里的父账也成线 (跨 room 的血缘); 同一个人派给自己 = 不画
  const s2 = room("adhoc:y", [A, B]);
  const k2 = say(s2, { author: B, kind: "ask", to: [A], text: "跨 room 的子账", for: parent.id }, { now: 4000 });
  const e = laneDeps([s, s2], tgt, 0, 10_000).filter((x) => x.msg === k2.id);
  assert.deepEqual(e.map((x) => [x.a, x.b, x.end]), [["tb", "ta", undefined]], "跨 room, 子账还开着 = 没有 end");
  assert.equal(laneDeps([s, s2], () => "same", 0, 10_000).length, 0, "两端同一泳道不画");
}
console.log("lane-deps.test ok");
