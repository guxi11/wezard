// 运行: npx tsx tests/skip-all-release.test.ts
// 切到 skip_all 时, 切换前就挂着的 danger 卡 (hook 长轮询) 要被放行; 学徒 / codex 原生提权的卡不动。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { WSClient } from "@wecom/aibot-node-sdk";
import { ConfigSchema } from "../shared/config.js";
import { makeApproveHandler, releaseForSkipAll } from "../daemon/approval.js";
import { listPending, resolvePending } from "../daemon/pending.js";

const log = pino({ level: "silent" });
const cfg = ConfigSchema.parse({ bot: { botId: "t", secret: "t" }, defaultChat: "user:tester", approval: {
  mode: "danger", matcher: ".*", batchCoalesceMs: 0, longPollSec: 30,
} });

class Client extends EventEmitter {
  isConnected = true;
  cards: any[] = [];
  notes: string[] = [];
  async sendMessage(_t: string, m: any): Promise<any> {
    if (m.template_card) this.cards.push(m.template_card);
    else this.notes.push(m.markdown?.content ?? "");
    return {};
  }
  async updateTemplateCard(): Promise<void> {}
}
const client = new Client();
const handler = makeApproveHandler({ cfg, log, client: client as unknown as WSClient, getMirrorTarget: () => "user:tester#t" });
const server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://localhost"), {} as never); });
const root = mkdtempSync(join(tmpdir(), "wezard-skipall-"));
const sock = join(root, "d.sock");
await new Promise<void>((r) => server.listen(sock, r));

const post = (body: unknown): Promise<any> => new Promise((resolve, reject) => {
  const req = request({ socketPath: sock, path: "/approve", method: "POST", headers: { "content-type": "application/json" } }, (res) => {
    let raw = "";
    res.on("data", (c) => { raw += c; });
    res.on("end", () => resolve(JSON.parse(raw)));
  });
  req.on("error", reject);
  req.end(JSON.stringify(body));
});
const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(cond(), what);
};
const DANGER = { session_id: "s-danger", tool_name: "Bash", tool_input: { command: "docker volume rm data" }, cwd: "/tmp" };

// ① danger 档下 danger 请求发卡并挂起 (用 docker volume rm: 强推在 skip_all 下默认仍发卡, 见 skip-all-keepcard.test.ts)
const parked = post(DANGER);
await until(() => client.cards.length === 1, "danger 卡已发出");
const native = post({ session_id: "s-native", cli_backend: "codex", hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "printf hi" }, cwd: "/tmp" });
await until(() => client.cards.length === 2, "codex 原生提权卡已发出");
assert.equal(listPending().length, 2);

// ② 切到 skip_all (同 config_set 的 applyHot) 再放行
cfg.approval.mode = "skip_all";
const released = await releaseForSkipAll({ client: client as unknown as WSClient, log });
assert.equal(released, 1, "只放行 danger 那一张");
const resp = await parked;
assert.equal(resp.decision, "allow", "挂着的 danger 请求被放行");
assert.equal(listPending().length, 1, "codex 原生提权卡仍挂着 (skip_all 不管它)");
assert.ok(client.notes.some((n) => n.includes("skip_all") && n.includes("Bash")), "群里有一条回执");

// ③ 之后的新 danger 请求: 直接 allow, 不再发卡
const before = client.cards.length;
const fresh = await post({ ...DANGER, session_id: "s-fresh" });
assert.equal(fresh.decision, "allow");
assert.equal(fresh.reason, "skip_all");
assert.equal(client.cards.length, before, "skip_all 下不再发卡");

// ④ 没有可放行的挂起请求 → 0, 不发回执
const notesBefore = client.notes.length;
assert.equal(await releaseForSkipAll({ client: client as unknown as WSClient, log }), 0);
assert.equal(client.notes.length, notesBefore);

// 收尾: 把原生提权那条拒掉, 让它的 handler 结束
const [left] = listPending();
resolvePending(left!.reqId, "deny");
assert.equal((await native).decision, "deny");
server.close();
rmSync(root, { recursive: true, force: true });
console.log("ok    skip-all-release");
process.exit(0);
