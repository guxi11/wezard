// 飞书 / Slack 群 id (`feishu:chat:oc_…`) 当 chatPolicy 键: config 层认得, steward 绑定解析命中 ①。
import assert from "node:assert/strict";
import { ConfigSchema } from "../shared/config.js";
import { chatBaseOf, chatPolicyOf } from "../daemon/chat-name.js";
import { pinChatKeys } from "../daemon/config-api.js";
import { appointedSteward } from "../daemon/steward.js";

const FS = "feishu:chat:oc_60f0d5f3680c5cb51888478a60d72111";
const cfg = ConfigSchema.parse({
  bot: { botId: "t", secret: "t" },
  defaultChat: "user:home",
  chatPolicy: { [FS]: { steward: "wezard" } },
});

assert.equal(chatBaseOf(cfg, FS), FS, "feishu 群 principal 原样当 base");
assert.equal(chatBaseOf(cfg, `${FS}#slot`), FS, "带 slot 的 key 折回 base");
assert.equal(chatBaseOf(cfg, "slack:chat:C123"), "slack:chat:C123");
assert.equal(chatBaseOf(cfg, "feishu:user:ou_abc"), "feishu:user:ou_abc");
assert.equal(chatBaseOf(cfg, "chat:wrX"), "chat:wrX", "企微写法不变");
assert.equal(chatBaseOf(cfg, "feishu:bogus:x"), "", "未知形状仍拒");
assert.equal(chatBaseOf(cfg, "feishu:chat:a/b"), "", "含 / 仍拒");

const r = pinChatKeys(cfg, { path: `chatPolicy.${FS}.steward`, op: "set", value: "wezard" } as never);
assert.ok(!("reason" in r), "config_set 不再拒飞书键");
assert.equal((r as { path: string }).path, `chatPolicy.${FS}.steward`);

assert.equal(chatPolicyOf(cfg, FS).steward, "wezard");
assert.equal(appointedSteward(cfg, FS), "wezard", "stewardRoute ① 的绑定读到类名");
console.log("feishu-chatpolicy-key ok");
