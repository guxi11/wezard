// 审批卡投递失败时的降级: 普通调用机器人可达 → 自动放行 (card_send_fail:auto_allow);
// 频率限制先退避重发 (成功则走正常点卡路径); 必发卡 / `.claude/**` 守卫 → ask; 不可达 → pass。
// 运行: npx tsx tests/card-send-fail.test.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { WSClient } from "@wecom/aibot-node-sdk";
import { ConfigSchema } from "../shared/config.js";
import { daemonRequest } from "../shared/daemon-client.js";
import { makeApproveHandler, installApprovalEventListener } from "../daemon/approval.js";

const log = pino({ level: "silent" });
const cfg = ConfigSchema.parse({
  bot: { botId: "test", secret: "test" }, defaultChat: "user:tester",
  approval: {
    mode: "all", matcher: ".*", batchCoalesceMs: 0, longPollSec: 3, fallbackOnError: "ask",
    askRules: ["Bash(echo askme*)"],
  },
});

const freqErr = { errcode: 846607, errmsg: "aibot send msg frequency limit exceeded, hint: [abc], more info at https://open.work.weixin.qq.com/devtool/query?e=846607" };
const otherErr = { errcode: 93006, errmsg: "invalid chatid" };

class Client extends EventEmitter {
  isConnected = true;
  // 每次 sendMessage 依序消费: "ok" = 成功, 其他 = 抛出该错误; 空数组 = 成功。
  failNext: Array<unknown> = [];
  sent: Array<{ target: string; type: string }> = [];
  updates = 0;
  async sendMessage(target: string, message: any): Promise<unknown> {
    const next = this.failNext.shift();
    if (next !== undefined && next !== "ok") throw next;
    this.sent.push({ target, type: message.msgtype });
    const card = message.template_card;
    if (!card) return {};
    const button = card.button_list?.find((b: any) => b.key.includes("deny"));
    assert.ok(button, "approval card carries a deny button");
    setImmediate(() => this.emit("event.template_card_event", {
      headers: { req_id: "click" },
      body: { from: { userid: "tester" }, event: { template_card_event: { event_key: button.key, task_id: card.task_id } } },
    }));
    return {};
  }
  async updateTemplateCard(): Promise<void> { this.updates++; }
}
const client = new Client();
installApprovalEventListener(client as unknown as WSClient, log, cfg);

const waits: number[] = [];
const handler = makeApproveHandler({
  cfg, log, client: client as unknown as WSClient,
  getMirrorTarget: () => "user:tester#card-send-fail",
  cardRetryDelaysMs: [1, 2, 3],
  sleep: async (ms) => { waits.push(ms); },
  nativeModal: {
    hasPane: () => true,
    answer: async () => ({ ok: true }),
    cancel: async () => ({ ok: true }),
    tell: async () => ({ ok: true }),
  },
});
const server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://localhost"), {} as never); });
const root = mkdtempSync(join(tmpdir(), "wezard-card-send-fail-"));
const sock = join(root, "d.sock");
await new Promise<void>((resolve) => server.listen(sock, resolve));
let seq = 0;
const approve = async (body: Record<string, unknown>) =>
  (await daemonRequest("POST", "/approve", {
    socketPath: sock,
    body: { session_id: `s${++seq}`, cwd: root, ...body },
    timeoutMs: 5000,
  })).json as { decision: string; reason?: string };

try {
  // ① 普通调用 + 频率限制重试耗尽 → allow, reason 带明确标识; 等待表依次用满。
  client.failNext = [freqErr, freqErr, freqErr, freqErr, freqErr];
  waits.length = 0;
  const r1 = await approve({ tool_name: "Bash", tool_input: { command: "cat package.json" } });
  assert.equal(r1.decision, "allow", `ordinary freq-limit fail → allow, got ${JSON.stringify(r1)}`);
  assert.equal(r1.reason, "card_send_fail:auto_allow");
  assert.deepEqual(waits, [1, 2, 3], "backoff delays used in order");
  assert.equal(client.failNext.length, 1, "initial attempt + 3 retries = 4 attempts");
  client.failNext = [];

  // ② 频率限制错误仅出现在 Error.message (无 errcode 字段) 时同样识别并退避。
  const freqMsgErr = new Error("aibot send msg frequency limit exceeded, more info at https://open.work.weixin.qq.com/devtool/query?e=846607");
  client.failNext = [freqMsgErr, otherErr, otherErr];
  waits.length = 0;
  const r2 = await approve({ tool_name: "Bash", tool_input: { command: "grep foo bar.txt" } });
  assert.equal(r2.decision, "allow", "frequency limit by message text is retried then ordinary call allowed");
  assert.deepEqual(waits, [1], "one rate-limit retry before the non-frequency error stops retrying");
  assert.equal(client.failNext.length, 0, "freq retry + shrunk retry consumed");

  // ③ 其他 send_card_fail (非限频) 普通调用 → allow。
  client.failNext = [otherErr, otherErr];
  waits.length = 0;
  const r3 = await approve({ tool_name: "Bash", tool_input: { command: "npm config get registry" } });
  assert.equal(r3.decision, "allow", "ordinary non-frequency send_card_fail → allow");
  assert.equal(r3.reason, "card_send_fail:auto_allow");
  assert.deepEqual(waits, [], "non-frequency failure does not back off");

  // ④ 必发卡 (askRules 命中) → 仍走 fallback 交本地确认 (ask), 不自动放行。
  client.failNext = [otherErr, otherErr];
  const r4 = await approve({ tool_name: "Bash", tool_input: { command: "echo askme now" } });
  assert.equal(r4.decision, "ask", "askRules hit must not auto-allow");
  assert.match(r4.reason ?? "", /^send_card_fail:.*:force_single$/, `reason keeps force_single marker: ${r4.reason}`);
  client.failNext = [];

  // ⑤ `.claude/**` 守卫 (guardActive) → 仍走 fallback 交本地确认 (ask)。
  client.failNext = [otherErr, otherErr];
  const r5 = await approve({ tool_name: "Write", tool_input: { file_path: "/tmp/x/.claude/settings.json", content: "{}" } });
  assert.equal(r5.decision, "ask", "claude-config guard must not auto-allow");
  assert.match(r5.reason ?? "", /^send_card_fail:.*:force_single$/);
  client.failNext = [];

  // ⑥ 机器人不可达 → pass (语义不变)。
  client.isConnected = false;
  const r6 = await approve({ tool_name: "Bash", tool_input: { command: "ls" } });
  assert.equal(r6.decision, "pass", "unreachable bot → pass, never allow");
  assert.match(r6.reason ?? "", /^ws_disconnected/);
  client.isConnected = true;

  // ⑦ 频率限制重试后成功 → 卡片发出, 走正常点卡路径 (此处点 deny → deny), 不自动放行。
  client.failNext = [freqErr, freqErr, "ok"];
  waits.length = 0;
  client.sent.length = 0;
  const r7 = await approve({ tool_name: "Bash", tool_input: { command: "ls -la" } });
  assert.equal(r7.decision, "deny", `retried card resolves via button click, got ${JSON.stringify(r7)}`);
  assert.deepEqual(waits, [1, 2], "two backoffs before the retry succeeds");
  assert.equal(client.failNext.length, 0, "all three send attempts happened");
  assert.equal(client.sent.filter((s) => s.type === "template_card").length, 1, "card delivered after retry");
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
}
console.log("card-send-fail checks passed");
