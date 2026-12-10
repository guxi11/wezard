// room_search (MCP) 的纯核: renderRowSearch —— 跨 room、作者 / 时间筛、新的在前、limit + 往前翻提示。
// 另核 ⌘K 的 searchRooms 抽出 matchRows 后行为不变 (消息命中仍新的在前、带片段)。
import assert from "node:assert/strict";
import { renderRowSearch, searchRooms } from "../shared/room-search.js";
import { buildRoomFact } from "../shared/room-view.js";
import { H, room, say, W } from "./room-fixture.js";
import type { RenderNames } from "../shared/room.js";

const a = W("wa"), b = W("wb"), h = H("alice");
const names: RenderNames = { nameOf: (w) => (w.kind === "wizard" ? "." + w.id : w.id), roomLabel: (id) => "R:" + id };

const r1 = room("chat:g1", [h, a, b]);
const r2 = room("dm:wa|wb", [a, b]);
say(r1, { author: h, text: "部署 失败 了, 谁看一下 deploy 日志" }, { now: 10_000 });
say(r1, { author: a, text: "deploy 脚本少了 PATH, 已修", to: [h] }, { now: 20_000 });
say(r2, { author: b, text: "Deploy 的回滚方案写在 docs/rollback.md", to: [a] }, { now: 30_000 });
say(r2, { author: a, text: "不相干的一句" }, { now: 40_000 });

const now = 50_000;
{
  const v = renderRowSearch([r1, r2], { query: "deploy" }, names, now);
  assert.equal(v.total, 3);
  const lines = v.text.split("\n");
  assert.match(lines[0]!, /命中 3 条/);
  assert.match(lines[1]!, /R:dm:wa\|wb\] \[[^\]]+\] \.wb → \.wa: Deploy 的回滚方案/, "新的在前, 带 room / 作者 / 收件人");
  assert.match(lines[3]!, /alice: 部署 失败/);
}
{
  const v = renderRowSearch([r1, r2], { query: "deploy", author: a }, names, now);
  assert.equal(v.total, 1, "作者筛");
  assert.match(v.text, /\.wa → alice: deploy 脚本/);
}
{
  const v = renderRowSearch([r1, r2], { query: "DEPLOY 日志" }, names, now);
  assert.equal(v.total, 1, "多词都要命中, 不分大小写");
}
{
  const v = renderRowSearch([r1, r2], { query: "deploy", since: 15_000, until: 30_000 }, names, now);
  assert.equal(v.total, 1, "时间窗 [since, until)");
}
{
  const v = renderRowSearch([r1, r2], { query: "deploy", limit: 2 }, names, now);
  assert.equal(v.shown, 2);
  assert.match(v.text, /还有 1 条更早的命中.*until="1970-01-01T00:00:20\.000Z"/, "翻页提示给最后一条的时刻");
}
{
  const v = renderRowSearch([r1, r2], { query: "没有的词" }, names, now);
  assert.equal(v.total, 0);
  assert.match(v.text, /没有命中/);
}
{
  const facts = [r1, r2].map((s) => buildRoomFact(s, names));
  const res = searchRooms([r1, r2], facts, names, (id) => id, "deploy");
  assert.equal(res.msgTotal, 3);
  assert.deepEqual(res.msgs.map((m) => m.at), [30_000, 20_000, 10_000]);
}
console.log("room-search-tool ok");
