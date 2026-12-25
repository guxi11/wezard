// 多账号 N3 纯函数: 前缀收口 (topic-room / room-kind / room-class / stripNs) · 准入与 approvers 回落 · 同群归属。
import assert from "node:assert/strict";
import { ConfigSchema } from "../shared/config.js";
import { stripNs } from "../shared/account-ns.js";
import { CLAIM_TTL_MS, chatOwner, chatOwnerIn, claimGroup, claimedOwner, nativeGroupOf, type GroupClaims } from "../shared/chat-owner.js";
import { allowFromOf, approverDestOf, approversOf, instanceCfgOf } from "../shared/instance-policy.js";
import { accountOfRoomId, kindOfId, transportOfRoomId } from "../shared/room-kind.js";
import { classifyRoom, kindLabelOf, transportNameOf } from "../shared/room-class.js";
import { foreignThreadRoomId, isForeignId, parseForeignThreadId, parseThreadRoomId, topicRoomLabel } from "../shared/topic-room.js";
import { isGroupBase } from "../shared/session-label.js";
import { principalOf, approverAllowed } from "../daemon/card-port.js";

// ── 前缀收口 ──
assert.equal(stripNs("feishu@sales:chat:oc_x"), "chat:oc_x"); assert.equal(stripNs("feishu:chat:oc_x"), "chat:oc_x"); assert.equal(stripNs("chat:wrX"), "chat:wrX");
assert.equal(transportOfRoomId("feishu@sales:chat:oc_1"), "feishu"); assert.equal(transportOfRoomId("slack@ops:thread:C1/1.2"), "slack");
assert.equal(transportOfRoomId("feishu:chat:oc_1"), "feishu"); assert.equal(transportOfRoomId("chat:wx_a"), "weixin"); assert.equal(transportOfRoomId("chat:wrA"), "wecom");
assert.equal(transportOfRoomId("dm:a|b"), undefined);
assert.equal(accountOfRoomId("feishu@sales:chat:oc_1"), "sales"); assert.equal(accountOfRoomId("feishu:chat:oc_1"), "default"); assert.equal(accountOfRoomId("chat:wrA"), undefined);
assert.equal(kindOfId("feishu@sales:thread:oc_1/r"), "thread"); assert.equal(kindOfId("slack@ops:user:U1"), "direct"); assert.equal(kindOfId("feishu@sales:chat:oc_1"), "group");
assert.equal(kindOfId("feishu:thread:oc_1/r"), "thread");
// 账号名恰好叫 thread / user 也不串 (它在 @ 段, 不在 rest)
assert.equal(kindOfId("feishu@user:chat:oc_1"), "group");

assert.equal(isForeignId("feishu@a:chat:C"), true); assert.equal(isForeignId("chat:wrX"), false);
assert.deepEqual(parseForeignThreadId("feishu@a:thread:C/R"), { channel: "feishu@a:chat:C", post: "R" }, "话题 room 的频道键保留账号段");
assert.deepEqual(parseForeignThreadId("feishu:thread:C/R"), { channel: "feishu:chat:C", post: "R" });
assert.deepEqual(parseThreadRoomId("slack@ops:thread:C1/1700000000.1"), { channel: "slack@ops:chat:C1", post: "1700000000.1" });
assert.equal(parseForeignThreadId("feishu@a:chat:C"), undefined);
assert.equal(foreignThreadRoomId("feishu@a:chat:C", "R"), "feishu@a:thread:C/R"); assert.equal(foreignThreadRoomId("feishu:chat:C", "R"), "feishu:thread:C/R");
assert.equal(topicRoomLabel({ channel: "feishu@a:chat:oc_abcdefghij", post: "xxxxxx123456" }, ""), "oc_abcde · 帖 123456");
assert.equal(isGroupBase("feishu@a:chat:oc_1"), true); assert.equal(isGroupBase("feishu@a:thread:oc_1/r"), false); assert.equal(isGroupBase("feishu@a:user:ou"), false);

// 展示名带账号, 默认不变
assert.equal(transportNameOf("feishu"), "飞书"); assert.equal(transportNameOf("feishu", "default"), "飞书"); assert.equal(transportNameOf("feishu", "sales"), "飞书·sales");
assert.equal(kindLabelOf("group", "feishu"), "飞书群"); assert.equal(kindLabelOf("group", "feishu", "sales"), "飞书·sales 群");
assert.equal(kindLabelOf("group", "slack", "ops"), "Slack·ops 频道"); assert.equal(kindLabelOf("group", "wecom"), "企微群");
assert.deepEqual(classifyRoom("feishu:chat:oc_1"), { kind: "group", transport: "feishu", kindLabel: "飞书群", kindShort: "群" }, "默认账号分类与老版本一字不变");
assert.deepEqual(classifyRoom("feishu@sales:chat:oc_1"), { kind: "group", transport: "feishu", account: "sales", kindLabel: "飞书·sales 群", kindShort: "群" });

// ── approvers / allowFrom ──
const cfg = ConfigSchema.parse({
  bot: { botId: "b", secret: "s" }, defaultChat: "user:boss",
  approval: { approvers: ["user:boss"] },
  wrc: { allowFrom: ["user:boss", "feishu:ou_g"] },
  transports: {
    feishu: { appId: "a", appSecret: "s", approvers: ["feishu:ou_def"], allowFrom: ["feishu:ou_def"] },
    slack: { botToken: "xoxb-1", appToken: "xapp-1" },
    accounts: {
      sales: { kind: "feishu", appId: "a2", appSecret: "s2", approvers: ["feishu@sales:ou_s"], allowFrom: ["feishu@sales:ou_s", "feishu@sales:chat:oc_1"] },
      ops: { kind: "slack", botToken: "xoxb-2", appToken: "xapp-2" },
      open: { kind: "feishu", appId: "a3", appSecret: "s3", approvers: [] },
    },
  },
});
assert.equal(instanceCfgOf(cfg, "feishu", "sales")?.approvers?.[0], "feishu@sales:ou_s");
assert.equal(instanceCfgOf(cfg, "slack", "sales"), undefined, "kind 对不上 = 没有该实例");
assert.equal(instanceCfgOf(cfg, "feishu")?.approvers?.[0], "feishu:ou_def"); assert.equal(instanceCfgOf(cfg, "wecom"), undefined);
assert.deepEqual(allowFromOf(cfg, "wecom"), ["user:boss", "feishu:ou_g"]);
assert.deepEqual(allowFromOf(cfg, "feishu"), ["user:boss", "feishu:ou_g", "feishu:ou_def"], "默认实例 = 全局 ∪ 默认实例");
assert.deepEqual(allowFromOf(cfg, "feishu", "sales"), ["user:boss", "feishu:ou_g", "feishu@sales:ou_s", "feishu@sales:chat:oc_1"]);
assert.deepEqual(allowFromOf(cfg, "slack", "ops"), ["user:boss", "feishu:ou_g"], "没写 allowFrom = 只有全局");
assert.deepEqual(approversOf(cfg, "feishu", "sales"), ["feishu@sales:ou_s"]);
assert.deepEqual(approversOf(cfg, "slack", "ops"), ["user:boss"], "缺省回落全局 approvers");
assert.deepEqual(approversOf(cfg, "feishu", "open"), [], "写了 [] = 该实例不限");
assert.deepEqual(approversOf(cfg, "wecom"), ["user:boss"]);
assert.equal(approverDestOf(cfg, "feishu", "sales"), "feishu@sales:ou_s"); assert.equal(approverDestOf(cfg, "slack", "ops"), "user:boss"); assert.equal(approverDestOf(cfg), "user:boss");
const bare = ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, defaultChat: "user:home" });
assert.equal(approverDestOf(bare), "user:home", "没有审批人 → defaultChat"); assert.equal(approverDestOf({ ...bare, defaultChat: "" }), undefined);
assert.deepEqual(approversOf({ approval: { approvers: ["user:x"] } } as never, "feishu", "sales"), ["user:x"], "局部配置 (没有 transports 节) 不抛");

// 点击人: 命名账号 id 与老前缀互不放行
assert.equal(principalOf("feishu@sales:ou_s"), "feishu@sales:ou_s");
assert.equal(principalOf("feishu@sales:ou_s#slot"), "feishu@sales:ou_s"); assert.equal(principalOf("feishu:ou_s"), "feishu:ou_s");
assert.equal(approverAllowed(["feishu@sales:ou_s"], "feishu@sales:ou_s"), true);
assert.equal(approverAllowed(["feishu@sales:ou_s"], "feishu:ou_s"), false, "老 feishu:ou_s (另一个 app 的同名 open_id) 不得顶替");
assert.equal(approverAllowed(["feishu:ou_s"], "feishu@sales:ou_s"), false);

// ── 同群归属 ──
assert.equal(nativeGroupOf("feishu@a:chat:C"), "feishu:chat:C"); assert.equal(nativeGroupOf("feishu@b:thread:C/R"), "feishu:chat:C");
assert.equal(nativeGroupOf("feishu@a:user:ou_x"), undefined, "DM 不争主"); assert.equal(nativeGroupOf("chat:wrA"), undefined);
const R = (id: string, openedAt?: number) => ({ id, openedAt });
assert.equal(chatOwner([], "feishu:chat:C"), undefined, "没 room = 没主人 (谁先建谁是主)");
assert.equal(chatOwner([R("feishu@b:chat:C", 20), R("feishu@a:chat:C", 10)], "feishu:chat:C"), "a", "最早建立者是主人");
assert.equal(chatOwner([R("feishu:chat:C", 5), R("feishu@a:chat:C", 10)], "feishu:chat:C"), "default", "默认账号也可以是主人");
assert.equal(chatOwner([R("feishu@a:chat:C", 10), R("feishu@b:chat:D", 1)], "feishu:chat:C"), "a", "别的群不相干");
assert.equal(chatOwner([R("feishu@b:thread:C/R", 3), R("feishu@a:chat:C", 10)], "feishu:chat:C"), "b", "话题 room 也算该群的 room");
assert.equal(chatOwner([R("feishu@a:chat:C"), R("feishu@b:chat:C", 99)], "feishu:chat:C"), "b", "读不到建立时间的排最后");
assert.equal(chatOwner([R("feishu@b:chat:C", 1), R("feishu@a:chat:C", 1)], "feishu:chat:C"), "a", "同时间按 id 定稳定赢家");
assert.equal(chatOwner([R("slack@a:chat:C", 1)], "feishu:chat:C"), undefined, "不同 kind 不是同一个群");
// 账本口子: 只取候选 room 的 openedAt; 损坏的 room 不抛; 冷归档照样占位
const opened: Record<string, number> = { "feishu@b:chat:C": 50, "feishu@a:chat:C": 60, "feishu@z:chat:D": 1 };
const read: string[] = [];
const ledger = {
  ids: () => [...Object.keys(opened), "chat:wrA", "dm:x|y"],
  get: (id: string) => { read.push(id); if (id === "feishu@a:chat:C") throw new Error("broken"); return { openedAt: opened[id] }; },
};
assert.equal(chatOwnerIn(ledger, "feishu:chat:C"), "b");
assert.deepEqual(read.sort(), ["feishu@a:chat:C", "feishu@b:chat:C"], "只读同一个群的候选");
assert.equal(chatOwnerIn({ ...ledger, archivedStates: () => [{ id: "feishu@cold:chat:C", openedAt: 7 }] }, "feishu:chat:C"), "cold", "归档的冷 room 照样占着主人位");
// 空窗占位: 同步 check-and-set, 先到先得; 过期失效; 互不相干的群各占各的
{
  const claims: GroupClaims = new Map();
  assert.equal(claimedOwner(claims, "feishu:chat:C", 0), undefined);
  assert.equal(claimGroup(claims, "feishu:chat:C", "sales", 1000), "sales");
  assert.equal(claimGroup(claims, "feishu:chat:C", "team", 1000), "sales", "第二路拿到的是第一路的占位");
  assert.equal(claimGroup(claims, "feishu:chat:D", "team", 1000), "team", "别的群各占各的");
  assert.equal(claimedOwner(claims, "feishu:chat:C", 1000 + CLAIM_TTL_MS - 1), "sales");
  assert.equal(claimedOwner(claims, "feishu:chat:C", 1000 + CLAIM_TTL_MS), undefined, "占位过期 = 不再挡人");
  assert.equal(claimGroup(claims, "feishu:chat:C", "team", 1000 + CLAIM_TTL_MS), "team", "过期后另一个账号可占");
}
console.log("multi-account-policy.test.ts ok");
