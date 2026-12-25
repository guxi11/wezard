import assert from "node:assert/strict";
import { ConfigSchema } from "../shared/config.js";
import { accountOfId, instanceKey, isNamespaced, nsPrefix, parseInstanceKey, parseNs, stripAccount, validAccountName, withAccount } from "../shared/account-ns.js";

assert.deepEqual(parseNs("feishu:chat:oc_x"), { kind: "feishu", account: "default", rest: "chat:oc_x" }, "老前缀 = 默认账号");
assert.deepEqual(parseNs("slack@ops-2:thread:C1/1700000000.000100"), { kind: "slack", account: "ops-2", rest: "thread:C1/1700000000.000100" });
assert.equal(parseNs("chat:wrX"), undefined); assert.equal(parseNs("feishu@:x"), undefined); assert.equal(parseNs("feishu@Big:x"), undefined);
assert.equal(parseNs("dm:a|b"), undefined);
assert.equal(nsPrefix("feishu"), "feishu:"); assert.equal(nsPrefix("feishu", "default"), "feishu:"); assert.equal(nsPrefix("feishu", "sales"), "feishu@sales:");
assert.equal(instanceKey("feishu"), "feishu"); assert.equal(instanceKey("feishu", "sales"), "feishu#sales");
assert.deepEqual(parseInstanceKey("feishu#sales"), { kind: "feishu", account: "sales" }); assert.deepEqual(parseInstanceKey("slack"), { kind: "slack", account: "default" });
assert.equal(isNamespaced("feishu@a:ou_x"), true); assert.equal(isNamespaced("user:x"), false);
assert.equal(accountOfId("feishu@a:ou_x"), "a"); assert.equal(withAccount("feishu:chat:oc_x", "b"), "feishu@b:chat:oc_x"); assert.equal(withAccount("chat:wrX", "b"), "chat:wrX");
assert.equal(stripAccount("feishu@b:chat:oc_x"), "feishu:chat:oc_x");
assert.equal(validAccountName("sales"), true); assert.equal(validAccountName("default"), false); assert.equal(validAccountName("Sales"), false); assert.equal(validAccountName("a:b"), false);

const base = { bot: { botId: "b", secret: "s" } };
const ok = ConfigSchema.parse({ ...base, transports: { feishu: { appId: "a", appSecret: "s" }, accounts: { sales: { kind: "feishu", appId: "a2", appSecret: "s2", approvers: ["feishu@sales:ou_1"] }, ops: { kind: "slack", botToken: "xoxb-1", appToken: "xapp-1" } } } });
assert.equal(ok.transports.accounts.sales!.kind, "feishu"); assert.equal(ok.transports.accounts.ops!.kind, "slack");
assert.deepEqual(ConfigSchema.parse(base).transports.accounts, {}, "不配 accounts = 空, 老配置照旧");
assert.throws(() => ConfigSchema.parse({ ...base, transports: { accounts: { default: { kind: "feishu", appId: "a", appSecret: "s" } } } }), /default/, "default 保留给老形状");
assert.throws(() => ConfigSchema.parse({ ...base, transports: { accounts: { Bad: { kind: "feishu", appId: "a", appSecret: "s" } } } }));
console.log("account-ns.test.ts ok");
