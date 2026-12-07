// P0-3: MCP 工具面的发现兜底 —— initialize 之后到点没有 tools/list → warn + onToolsListMissing;
// 有 tools/list / tools/call 的会话不告警; 不带 x-wezard-relay 的 tools/call (手写 curl 绕过) 记 warn。
// 运行: npx tsx tests/mcp-discovery.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";

process.env.WEZARD_MCP_DISCOVERY_MS = "60";
process.env.WEZARD_DAEMON_SOCK = join(mkdtempSync(join(tmpdir(), "wz-nosock-")), "absent.sock");

const { registerMcpHttp } = await import("../daemon/mcp-http.js");
const { DAEMON_TOKEN_HEADER } = await import("../shared/daemon-token.js");

const TOKEN = "tkn";
const sock = join(mkdtempSync(join(tmpdir(), "wz-disc-")), "d.sock");
const warns: Array<{ msg: string; fields: Record<string, unknown> }> = [];
const log: any = {
  info: () => {}, debug: () => {}, error: () => {},
  warn: (fields: Record<string, unknown>, msg: string) => { warns.push({ msg, fields }); },
  child: () => log,
};
const gaps: Array<{ sessionId?: string; tmuxPane?: string }> = [];
const routes = new Map<string, (req: any, res: any, url: URL) => unknown>();
const fakeHttp = { register: (k: string, h: any) => routes.set(k, h) } as any;
const { json } = await import("../daemon/http.js");
registerMcpHttp(fakeHttp, { tokenOk: (req) => req.headers[DAEMON_TOKEN_HEADER] === TOKEN, log, onToolsListMissing: (ident) => gaps.push(ident) });

const server: Server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://wezard");
  const h = routes.get(`${req.method} ${url.pathname}`);
  if (!h) return json(res, 404, { error: "not_found" });
  await h(req, res, url);
});
await new Promise<void>((r) => server.listen(sock, r));

/** 发一条 JSON-RPC POST 到假 socket 上的 /mcp。 */
const rpc = (body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request({
      socketPath: sock, method: "POST", path: "/mcp",
      headers: {
        host: "wezard", accept: "application/json, text/event-stream", "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload)),
        [DAEMON_TOKEN_HEADER]: TOKEN, ...headers,
      },
    } as any, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(payload);
  });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "probe", version: "0" } } };
const list = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };
const call = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "no_such_tool", arguments: {} } };
const discoveryWarns = (): number => warns.filter((w) => w.msg.includes("tools/list")).length;

// ① initialize 之后没有 tools/list: 到点 warn + 回调 (带 pane)
{
  const r = await rpc(init, { "x-wezard-pane": "%901" });
  assert.equal(r.status, 200);
  await sleep(150);
  assert.equal(discoveryWarns(), 1, "initialize 后 60ms 没有 tools/list → warn");
  assert.deepEqual(gaps, [{ tmuxPane: "%901" }], "回调带上身份, 用来挂下一次注入的提示");
}

// ② 同一 pane 之后又有 initialize: 只判一次, 不再 warn
{
  await rpc(init, { "x-wezard-pane": "%901" });
  await sleep(150);
  assert.equal(discoveryWarns(), 1, "同一 pane 只判一次");
}

// ③ initialize + tools/list: 不告警 (工具面被发现)
{
  await rpc(init, { "x-wezard-pane": "%902", "x-wezard-relay": "1" });
  await rpc(list, { "x-wezard-pane": "%902", "x-wezard-relay": "1" });
  await sleep(150);
  assert.equal(discoveryWarns(), 1, "见过 tools/list 的会话不告警");
}

// ④ initialize + tools/call 同样算发现
{
  await rpc(init, { "x-wezard-pane": "%903", "x-wezard-relay": "1" });
  await rpc(call, { "x-wezard-pane": "%903", "x-wezard-relay": "1" });
  await sleep(150);
  assert.equal(discoveryWarns(), 1, "tools/call 出现就说明工具面在用了");
}

// ⑤ 不带 x-wezard-relay 的 tools/call (手写 curl 绕过 relay) → warn; 带头的没有
{
  const bypass = (): number => warns.filter((w) => w.msg.includes("绕开了 relay")).length;
  const before = bypass();
  await rpc(call, { "x-wezard-pane": "%904" });
  assert.equal(bypass(), before + 1, "无 relay 头的 tools/call 记 warn");
  await rpc(call, { "x-wezard-pane": "%905", "x-wezard-relay": "1" });
  assert.equal(bypass(), before + 1, "relay 的正常调用不记");
}

server.close();
console.log("mcp-discovery ok");
