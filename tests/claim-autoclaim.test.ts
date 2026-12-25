// 自动认领 (daemon/claim.ts shouldAutoClaim): 全空老配置照旧认领; 命名账号永不认领; 任一实例 allowFrom 非空 = 已有人管, 不认领。
import assert from "node:assert/strict";
import { ConfigSchema } from "../shared/config.js";
import { shouldAutoClaim } from "../daemon/claim.js";

const mk = (over: Record<string, unknown> = {}) => ConfigSchema.parse({ bot: { botId: "b", secret: "s" }, ...over });
const feishu = { appId: "a", appSecret: "s" };

assert.equal(shouldAutoClaim(mk(), true), true, "全空老配置: 首个私聊照旧认领");
assert.equal(shouldAutoClaim(mk(), true, "default"), true, "默认账号 = 老形状");
assert.equal(shouldAutoClaim(mk(), false), false, "群不认领");
assert.equal(shouldAutoClaim(mk({ wrc: { allowFrom: ["user:x"] } }), true), false, "全局非空不认领");
assert.equal(shouldAutoClaim(mk({ transports: { accounts: { sales: { kind: "feishu", ...feishu } } } }), true, "sales"), false, "命名账号的人话永不自动认领 (即使一切为空)");
assert.equal(shouldAutoClaim(mk({ transports: { feishu: { ...feishu, allowFrom: ["feishu:ou_a"] } } }), true), false, "全局空 + 默认飞书实例非空 → 不认领 (含企微来的首个私聊)");
assert.equal(shouldAutoClaim(mk({ transports: { slack: { botToken: "xoxb-1", appToken: "xapp-1", allowFrom: ["slack:U1"] } } }), true), false, "任一实例非空都算");
assert.equal(shouldAutoClaim(mk({ transports: { accounts: { sales: { kind: "feishu", ...feishu, allowFrom: ["feishu@sales:ou_a"] } } } }), true), false, "全局空 + 命名实例非空 → 不认领");
assert.equal(shouldAutoClaim(mk({ transports: { feishu, accounts: { ops: { kind: "slack", botToken: "xoxb-2", appToken: "xapp-2", allowFrom: [] } } } }), true), true, "实例 allowFrom 为空数组 = 没人管, 照旧认领");
console.log("claim-autoclaim.test.ts ok");
