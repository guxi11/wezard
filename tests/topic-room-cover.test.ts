// 帖子 / 频道 room 的答复不走占位气泡覆盖 (2026-12-05 人报): 覆盖是 replyStream 到帖子原生的
// aibot 会话 —— 帖子评论区看不到答复, 而且那条 stream 回复会带上入站帧的整帖引用, 企微画不出来,
// 正文尾部落一行「[不支持的内容]」。这里断言覆盖判据按 planOutbound 的目标源判定。
import assert from "node:assert/strict";
import type { MsgRow } from "../shared/room.js";
import { mayCoverPlaceholder, planOutbound, topicOutboundSource, type OutboundDeps } from "../daemon/outbound.js";

const TOPIC = "topic:T1/P1";      // 新口径: 一个帖子一个 room, 企微侧 = 评论根帖
const POST_ROOM = "chat:opkP";    // 存量帖子 room (channel-posts 有配对)
const CHANNEL = "chat:T1";        // 存档频道 room
const GROUP = "chat:wrG";         // 普通群
const WX = "chat:wx_1";

const deps: OutboundDeps = {
  wxOwns: (id) => id === "wx_1",
  isTopic: (base) => base === CHANNEL,
  postRefOf: (base) => (base === POST_ROOM ? { channel: "T1", post: "p1" } : undefined),
  channelAction: () => ({ action: "post" }),
};

const reply = (room: string): MsgRow => ({
  op: "msg", at: 1, room, id: "r.1", seq: 2, author: { kind: "wizard", id: "w1" },
  ord: 1, speak: "member", kind: "reply", text: "x", wake: [], origin: "tool",
  re: ["h.1"], status: "done",
} as MsgRow);

// ① topic room: 答复是评论回根帖 → 不覆盖占位气泡。
{
  const plan = planOutbound(TOPIC, reply(TOPIC), deps);
  assert.deepEqual(plan, { via: "post", channel: "T1", post: "P1" });
  assert.equal(mayCoverPlaceholder(plan), false, "topic room 的答复必须走 send_reply, 不盖占位气泡");
}

// ② 存量帖子 room (有 channel-posts 配对): 同上。
{
  const plan = planOutbound(POST_ROOM, reply(POST_ROOM), deps);
  assert.deepEqual(plan, { via: "post", channel: "T1", post: "p1" });
  assert.equal(mayCoverPlaceholder(plan), false, "帖子 room 的答复必须评论根帖");
}

// ③ 存档频道 room: 发新帖, 也不盖。
{
  const plan = planOutbound(CHANNEL, reply(CHANNEL), deps);
  assert.equal(plan.via, "channel");
  assert.equal(mayCoverPlaceholder(plan), false, "频道 room 的答复进频道, 不盖原生会话的气泡");
}

// ④ 普通群 / 微信: 答复就发在本聊天里, 照旧覆盖占位气泡 (现行为不变)。
{
  assert.equal(mayCoverPlaceholder(planOutbound(GROUP, reply(GROUP), deps)), true);
  assert.equal(mayCoverPlaceholder(planOutbound(WX, reply(WX), deps)), true);
}

// ⑤ 入站决定挂不挂占位气泡的判据: 帖子 / 频道源一律不挂 (挂了没人收口, 企微留一条不会消失的
//    「…」——2026-12-05 人报的 <emoji> tpmt-100: … 气泡); 群 / 微信照旧挂。
{
  assert.equal(topicOutboundSource(TOPIC, deps), true, "topic room 的占位气泡开不得");
  assert.equal(topicOutboundSource(POST_ROOM, deps), true, "存量帖子 room 的占位气泡开不得");
  assert.equal(topicOutboundSource(CHANNEL, deps), true, "频道 room 的占位气泡开不得");
  assert.equal(topicOutboundSource(GROUP, deps), false, "群里的占位气泡照旧 (覆盖路径仍在)");
  assert.equal(topicOutboundSource(WX, deps), false, "微信里的占位气泡照旧");
}

console.log("topic-room-cover: OK");
