// send_file 的落点判据: 绑定 room 本来就镜像进企微 (有人可见); dm / adhoc 只在 rolepage,
// 只有当前成员里真有人 (kind === "human") 才算有人看得见。
import assert from "node:assert/strict";
import { applyOp, hasHumanAudience, leaveOps } from "../shared/room.js";
import { H, room, uid, W } from "./room-fixture.js";

const X = W(uid(1)), Y = W(uid(2));

// ① 绑定 room: 成员全 wizard 也有人可见 (消息镜像进企微)
assert.equal(hasHumanAudience(room("chat:wrAbc123", [X, Y]), "chat:wrAbc123"), true);
assert.equal(hasHumanAudience(room("user:U1", [X]), "user:U1"), true);
assert.equal(hasHumanAudience(room("topic:C1/P1", [X]), "topic:C1/P1"), true);

// ② dm / adhoc 只有 wizard 成员: 没人看得见
assert.equal(hasHumanAudience(room("dm:" + uid(1) + "|" + uid(2), [X, Y]), "dm:" + uid(1) + "|" + uid(2)), false);
assert.equal(hasHumanAudience(room("adhoc:deadbeef", [X, Y]), "adhoc:deadbeef"), false);

// ③ 非绑定 room 里有人成员: 放行
const withHuman = room("adhoc:deadbeef", [X, Y, H("U1")]);
assert.equal(hasHumanAudience(withHuman, "adhoc:deadbeef"), true);

// ④ 人离开之后又没人看得见了
{
  const s = room("adhoc:deadbeef", [X, H("U1")]);
  leaveOps(s, H("U1"), X, 9_000).forEach((o) => applyOp(s, o));
  assert.equal(hasHumanAudience(s, "adhoc:deadbeef"), false);
}

// ⑤ state 缺席 (room 还没建): 按 id 判 —— 绑定 room 仍有人可见, dm 不是
assert.equal(hasHumanAudience(undefined, "chat:wrAbc123"), true);
assert.equal(hasHumanAudience(undefined, "dm:" + uid(1) + "|" + uid(2)), false);

console.log("room-human-audience ok");
