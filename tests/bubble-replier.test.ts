// 占位卡头 / 冷启动对象 = 真会回话的人 (daemon/bare-route.ts replierTargetOf)。纯函数, 不联网。
import assert from "node:assert/strict";
import { replierTargetOf } from "../daemon/bare-route.js";
import type { Who } from "../shared/room.js";

const w = (id: string): Who => ({ kind: "wizard", id });
const targets: Record<string, string> = { u1: "chat:t#lisct-1", u2: "chat:t#lisct-2" };
const targetOf = (uid: string) => targets[uid];
const fallback = "chat:t#lisct-8";

// 话题 room: 接待人 (-8) 已退群, host 是 -1 → 卡头取 host
assert.equal(replierTargetOf({ to: undefined, host: w("u1"), targetOf, fallback }), "chat:t#lisct-1");
// 点名优先于 host
assert.equal(replierTargetOf({ to: [w("u2")], host: w("u1"), targetOf, fallback }), "chat:t#lisct-2");
// 没有 host → 回落接待人
assert.equal(replierTargetOf({ to: undefined, host: undefined, targetOf, fallback }), fallback);
// host 是人 / 名册查不到 → 回落
assert.equal(replierTargetOf({ to: undefined, host: { kind: "human", id: "x" }, targetOf, fallback }), fallback);
assert.equal(replierTargetOf({ to: undefined, host: w("ghost"), targetOf, fallback }), fallback);
// 点名者查不到 target → 退到 host
assert.equal(replierTargetOf({ to: [w("ghost")], host: w("u1"), targetOf, fallback }), "chat:t#lisct-1");
console.log("bubble-replier ok");
