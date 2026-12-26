// 没填企微凭据 (只接飞书 / Slack) 时: 不建长连接、ready 立即成立、status 标 unconfigured, daemon 不会因企微 fatal 退出。
import assert from "node:assert/strict";
import pino from "pino";
import { ConfigSchema } from "../shared/config.js";
import { startWs, wecomConfigured } from "../daemon/ws.js";
import { statusBody } from "../daemon/http.js";
import { endpointViews } from "../shared/transport-view.js";

const cfg = ConfigSchema.parse({});
assert.equal(wecomConfigured(cfg.bot), false);
assert.equal(wecomConfigured({ botId: "b", secret: "" }), false);
assert.equal(wecomConfigured({ botId: "b", secret: "s" }), true);

const ws = startWs(cfg.bot, pino({ level: "silent" }));
await ws.ready; // 不挂起
assert.equal(ws.status().phase, "unconfigured");
assert.equal(ws.status().authenticated, false);
assert.equal(ws.client.isConnected, false);
ws.reconnect("noop"); // dormant 下是空操作, 不会偷偷建连
assert.equal(ws.status().phase, "unconfigured");

// /status: wsConnected 兼容保留 (false), transports 按端点给出, 没配的企微标「未配置」而不是故障
const body = statusBody(cfg, ws, "/x/config.jsonc", undefined, undefined, {
  get: () => ({ transports: endpointViews({ wecom: { up: false }, feishu: { up: true }, "feishu#sales": { up: false } }, { wecom: wecomConfigured(cfg.bot), weixin: false }) }),
}) as { wsConnected: boolean; transports: Record<string, { configured: boolean; up: boolean }> };
assert.equal(body.wsConnected, false);
assert.equal(body.transports.wecom!.configured, false);
assert.deepEqual([body.transports.feishu!.up, body.transports["feishu#sales"]!.up], [true, false]);

await ws.shutdown();
assert.equal(ws.status().phase, "stopped");
console.log("ws dormant: ok");
