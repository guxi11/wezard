// shared/room-class.ts: room id (+ 旧 kind) → 语义 kind / transport / kindLabel / kindShort —— 企微维持今天的字面, 其它传输按各自叫法。
import assert from "node:assert/strict";
import { classifyRoom, withRoomClass } from "../shared/room-class.js";

const c = (id: string, legacy?: string) => classifyRoom(id, legacy);
const pick = (id: string, legacy?: string) => { const x = c(id, legacy); return [x.kind, x.transport, x.kindLabel, x.kindShort]; };

// 企微: 与改造前前端 KIND_WORD / shortRoom 逐字一致
assert.deepEqual(pick("chat:wrG", "wecom-group"), ["group", "wecom", "企微群", "群"]);
assert.deepEqual(pick("user:alice", "wecom-dm"), ["direct", "wecom", "企微单聊", "单聊"]);
assert.deepEqual(pick("topic:T/P", "topic-post"), ["thread", "wecom", "帖子", "帖子"]);
assert.deepEqual(pick("chat:opk1", "topic-post"), ["thread", "wecom", "帖子", "帖子"], "旧帖子 room (chat: 前缀) 靠旧 kind 认");
assert.deepEqual(pick("chat:T", "channel"), ["container", "wecom", "频道", "群"]);
assert.deepEqual(pick("chat:wrG"), ["group", "wecom", "企微群", "群"], "没有旧 kind 就按 id");
// 无传输
assert.deepEqual(pick("dm:a|b", "dm"), ["dm", undefined, "wizard 两人会话", "room"]);
assert.deepEqual(pick("adhoc:ff", "adhoc"), ["adhoc", undefined, "临时多人 room", "room"]);
// 微信: 一对一, 记 direct (保持 💬 / 「微信」)
assert.deepEqual(pick("chat:wx_u1", "wx"), ["direct", "weixin", "微信", "微信"]);
// 飞书 / Slack
assert.deepEqual(pick("feishu:chat:oc_1"), ["group", "feishu", "飞书群", "群"]);
assert.deepEqual(pick("feishu:thread:t1"), ["thread", "feishu", "飞书话题", "帖子"]);
assert.deepEqual(pick("slack:user:U1"), ["direct", "slack", "Slack 私信", "单聊"]);
assert.deepEqual(pick("slack:thread:C1/1.2"), ["thread", "slack", "Slack 频道 thread", "帖子"]);
// 出口: kind 换成语义值, 旧值落 legacyKind, 其它字段原样
const out = withRoomClass({ id: "chat:wrG", kind: "wecom-group", title: "x" });
assert.deepEqual([out.kind, out.legacyKind, out.transport, out.kindLabel, out.title], ["group", "wecom-group", "wecom", "企微群", "x"]);
console.log("room-class ok");
