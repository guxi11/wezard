// In-process MCP endpoint: the daemon serves the same tool surface as a pane's
// stdio child, over StreamableHTTP on its control socket. The per-pane child that
// reaches it is mcp/relay.ts (no TCP port is left open for MCP: anything that listens
// on TCP can be squatted in a restart gap and would collect the token from the headers).
//
// Stateless by construction — one server + transport per request. The SDK binds a
// server to exactly one transport and JSON-RPC ids are per-connection, so sharing
// one registry across clients would cross-wire responses (two clients both calling
// initialize would collide). Building the registry is cheap (schema only), so pay
// it per request instead.
//
// The caller's identity cannot come from env here: the daemon is a single process
// with one env, while each request carries its own pane/session headers. That is
// what `mcpIdentity.run` is for — every handler downstream (selfRef → daemonPost)
// reads the store bound around this one request.
import type { IncomingMessage } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Logger } from "pino";
import { DAEMON_TOKEN_FILE, DAEMON_TOKEN_HEADER } from "../shared/daemon-token.js";
import { createCorpsServer, mcpIdentity } from "../mcp/tools.js";
import { toolLatency } from "./tool-latency.js";
import { json, readBody, type Handler, type HttpServer } from "./http.js";
import { envOf } from "../shared/home.js";
import { header, headerFrom } from "../shared/brand-ids.js";

// 头名各代都读 (现行 x-corps-*, 升级前就在跑的 pane 的 relay 进程仍发 x-agentteam-* / x-wezard-*): `headerFrom` 按后缀取。
/** relay 自报头: 有这个头 = 来自 mcp/relay.ts。没有它的 tools/call 是绕开工具面的原始请求
 *  (WendyQuincy0 12-07: 手写 curl POST /mcp 五次) —— 记一条 warn, 当场就能发现。 */
const RELAY_HEADER = "relay"; // 后缀: 读侧 `headerOf(req, RELAY_HEADER)` 各代前缀都认
/** initialize 之后多久还没见过 tools/list 就判「这个会话的工具面没被发现」。CLI 的 MCP 工具面是
 *  延迟加载的 (Claude Code 走 ToolSearch), 但注册本身一直在; 看不见是发现层的问题, 不是配置。 */
const DISCOVERY_GRACE_MS = Number(envOf("CORPS_MCP_DISCOVERY_MS")) || 30_000;

// Mirrors the stdio side's env reading: an empty value or a template that never
// got expanded (`${CORPS_PANE}` left verbatim in a config) is no identity at all.
const headerOf = (req: IncomingMessage, suffix: string): string | undefined => {
  const v = headerFrom((n) => { const raw = req.headers[n]; return (Array.isArray(raw) ? raw[0] : raw)?.trim(); }, suffix);
  return !v || v.includes("${") ? undefined : v;
};

const identityOf = (req: IncomingMessage): { sessionId?: string; tmuxPane?: string } => {
  const sessionId = headerOf(req, "session");
  const tmuxPane = headerOf(req, "pane");
  return { ...(sessionId ? { sessionId } : {}), ...(tmuxPane ? { tmuxPane } : {}) };
};

// 日志要的是「这一次调了什么」, 而 handleRequest 自己会拿走请求体: 先读一遍, 再把
// 解析结果作为第三参交回去, 让它不必去读一个已经空的流 (批量请求逐条记)。
type Rpc = { method?: string; params?: { name?: unknown } };
const rpcOf = (body: unknown): Rpc[] => (Array.isArray(body) ? body : [body]).filter((m): m is Rpc => !!m && typeof m === "object");

/** 一个 pane / 会话的发现状态 (跨请求; 进程生命周期)。键 = pane id (会话 /clear 会换
 *  sessionId, pane 不变), 没有 pane 时退回 sessionId。 */
type Ident = { sessionId?: string; tmuxPane?: string };
const discovery = new Map<string, { at: number; listed: boolean }>();
const identKey = (ident: Ident): string => ident.tmuxPane || ident.sessionId || "";

const markDiscovered = (ident: Ident): void => {
  const rec = discovery.get(identKey(ident));
  if (rec) rec.listed = true;
};

/** initialize 见了就起表; 到点还没见过 tools/list / tools/call 就 warn + 回调 (挂一行提示到它
 *  下一次注入)。同一个 pane 只判一次。 */
const armDiscovery = (ident: Ident, log: Logger, onMissing?: (ident: Ident) => void): void => {
  const key = identKey(ident);
  if (!key || discovery.has(key)) return;
  const now = Date.now();
  for (const [k, rec] of discovery) if (now - rec.at > 24 * 3600_000) discovery.delete(k); // 只留一天, 表不涨飞
  const rec = { at: now, listed: false };
  discovery.set(key, rec);
  const timer = setTimeout(() => {
    if (rec.listed || discovery.get(key) !== rec) return;
    log.warn({ pane: ident.tmuxPane, session: ident.sessionId, graceMs: DISCOVERY_GRACE_MS },
      "mcp: initialize 后没有 tools/list —— 这个会话的 MCP 工具面可能没被发现 (模型改用 curl /mcp 绕过)");
    try { onMissing?.(ident); } catch { /* 提示投不进去不影响 MCP */ }
  }, DISCOVERY_GRACE_MS);
  timer.unref?.();
};

const handlePost = (log: Logger, tokenOk: (req: IncomingMessage) => boolean, onToolsListMissing?: (ident: Ident) => void): Handler => async (req, res) => {
  if (!tokenOk(req)) {
    json(res, 403, {
      ok: false,
      reason: `POST /mcp 要出示 ${DAEMON_TOKEN_FILE} 里的口令 (header ${DAEMON_TOKEN_HEADER})`,
    });
    return;
  }
  const started = Date.now();
  const body = await readBody(req);
  const ident = identityOf(req);
  const rpcs = rpcOf(body);
  const viaRelay = !!headerOf(req, RELAY_HEADER);
  const server = createCorpsServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  // 请求结束就收掉这一对: 不关的话每个请求都留一个 transport + 一份注册表。
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await mcpIdentity.run(ident, () => transport.handleRequest(req, res, body));
  } catch (e) {
    log.error({ err: (e as Error).message, pane: ident.tmuxPane, session: ident.sessionId }, "mcp http request failed");
    if (!res.headersSent) json(res, 500, { ok: false, reason: "mcp transport failed" });
  } finally {
    const fields = { pane: ident.tmuxPane, session: ident.sessionId, ms: Date.now() - started, status: res.statusCode };
    for (const rpc of rpcs) {
      const tool = rpc.params && typeof rpc.params.name === "string" ? rpc.params.name : undefined;
      if (tool && rpc.method === "tools/call") toolLatency.record(tool, fields.ms);
      if (rpc.method === "initialize") armDiscovery(ident, log, onToolsListMissing);
      if (rpc.method === "tools/list" || rpc.method === "tools/call") markDiscovered(ident);
      if (rpc.method === "tools/call" && !viaRelay) {
        log.warn({ tool, ...fields }, `mcp: tools/call 不带 ${header("relay")} —— 绕开了 relay 的工具面 (多半是手写 curl / 自建 MCP 客户端)`);
      }
      if (rpc.method === "initialize" || rpc.method === "tools/call") log.info({ method: rpc.method, ...(tool ? { tool } : {}), ...fields }, "mcp http");
      else log.debug({ method: rpc.method, ...fields }, "mcp http");
    }
    if (rpcs.length === 0) log.debug(fields, "mcp http (no rpc method)");
  }
};

// Stateless: there is no standalone SSE stream to open and no session to delete, so
// both verbs answer 405 rather than pretending to hold state.
const notAllowed = (tokenOk: (req: IncomingMessage) => boolean): Handler => async (req, res) => {
  if (!tokenOk(req)) {
    json(res, 403, { ok: false, reason: `这条路由要出示 ${DAEMON_TOKEN_FILE} 里的口令 (header ${DAEMON_TOKEN_HEADER})` });
    return;
  }
  res.setHeader("Allow", "POST");
  json(res, 405, { ok: false, reason: "stateless MCP endpoint: only POST /mcp is served (no SSE stream, no sessions)" });
};

export const registerMcpHttp = (http: HttpServer, opts: { tokenOk: (req: IncomingMessage) => boolean; log: Logger; onToolsListMissing?: (ident: { sessionId?: string; tmuxPane?: string }) => void }): void => {
  const post = handlePost(opts.log, opts.tokenOk, opts.onToolsListMissing);
  http.register("POST /mcp", post);
  http.register("GET /mcp", notAllowed(opts.tokenOk));
  http.register("DELETE /mcp", notAllowed(opts.tokenOk));
};
