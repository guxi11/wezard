// 频道帖子专属群 (chat:opk…) 的原生 @ 帧在等待 topic_at_bot 配对超时后, 不得按普通未绑定群
// 走 onboarding / guide (那会在 chat:opk… 误生 kind=wecom-group 的幽灵房; 同一句由事件路径
// 正常落 topic room)。配上对 (channel-posts 有映射) 时照旧走频道引导。
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { installInboundRouter, type InboundOpts } from "../daemon/inbound.js";
import { learnChannelPost } from "../daemon/channel-posts.js";
import { bindWizardStore, loadWizardStore } from "../daemon/wizard.js";
import { baseOfKey } from "../shared/session-label.js";

const ROOT = mkdtempSync(join(tmpdir(), "inbound-ch-pair-"));
const cfg = ConfigSchema.parse({
  bot: { botId: "test", secret: "test" },
  daemon: { stateDir: join(ROOT, "state") },
  wrc: { allowFrom: ["user:tester"], channel: { history: { enabled: false } } },
  defaultChat: "user:home",
});
const store = bindWizardStore(loadWizardStore(join(ROOT, "wizards.json")));
store.upsert("user:home", { identity: "user:home", name: "gsw", description: "全局领主", kind: "global-steward", bornAt: 1 });

const handlers = new Map<string, (f: unknown) => Promise<void>>();
const dispatched: unknown[] = [];
const guides: InboundOpts extends { guideInbound?: (a: infer A) => unknown } ? A[] : never = [];
const bridge = {
  hasMirrorTarget: () => true, isOpenBubbleQuote: () => false, status: () => ({ mirrors: [] }),
  getCwd: () => ({ runningCwd: "/repo", defaultCwd: "/repo" }),
  newSession: async () => ({ ok: true }), armCharter: () => {},
  dispatch: async (a: unknown) => { dispatched.push(a); },
  chatRoster: () => [], peers: async () => [], interruptPane: async () => ({ ok: true }),
  killPane: async () => ({ ok: true }), submitPane: async () => ({ ok: true }),
};
const client = { on: (e: string, h: (f: unknown) => Promise<void>) => handlers.set(e, h), replyStream: async () => ({}) };
const guard = <T>(write: () => T) => ({ r: write(), note: Promise.resolve("") });
installInboundRouter(client as never, cfg, pino({ level: "silent" }), bridge as never, join(ROOT, "unused.jsonc"), guard as never, {
  channelPairWaitMs: 10,
  channelRoom: (base) => (base === "chat:opkPaired" ? "topic:topicP/p9" : undefined),
  guideInbound: async (a) => { guides.push(a); return { ok: true }; },
});
const text = handlers.get("message.text")!;
const frame = (chatid: string, msgid: string, content: string) => ({
  headers: { req_id: "r-" + msgid },
  body: { msgid, chattype: "group", chatid, from: { userid: "tester" }, msgtype: "text", text: { content }, compat_info: { source: "channel" } },
});

// ① 未配上频道 (配对超时): 丢弃, 不走引导 / 不起会话 / 不落行。
await text(frame("opkTimeout", "m1", "帮我看下"));
assert.equal(guides.length, 0, "配对超时不得走频道引导");
assert.equal(dispatched.length, 0, "也不当普通群消息派给 wizard");
assert.equal(store.all().some((r) => baseOfKey(r.target) === "chat:opkTimeout"), false, "chat:opk… 上不落任何身份/会话");

// ② 已配上频道 (映射在): 照旧进频道引导, 引导住 topic room, 状态键是频道键。
learnChannelPost(cfg, "chat:opkPaired", "topicP", "p9");
await text(frame("opkPaired", "m2", "帮我看下"));
assert.equal(guides.length, 1, "配上对后走频道引导");
assert.equal(guides[0]!.base, "chat:topicP", "引导状态键 = 频道键");
assert.equal(guides[0]!.room, "topic:topicP/p9", "引导化身住人说话的 topic room");

console.log("inbound channel pair timeout ok");
