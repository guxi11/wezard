// 运行: npx tsx tests/skip-all-keepcard.test.ts
// approval.skipAll.keepCardPatterns (admin 7aeb85fc.918): skip_all 下命中者仍出审批卡 (单次确认), 其余照旧放行。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { WSClient } from "@wecom/aibot-node-sdk";
import { ConfigSchema, KEEP_CARD_DELETE_REMOTE, KEEP_CARD_FORCE_PUSH } from "../shared/config.js";
import { makeApproveHandler, releaseForSkipAll } from "../daemon/approval.js";
import { keepCardOf } from "../daemon/danger.js";
import { listPending, resolvePending } from "../daemon/pending.js";
import { parseConfirmContext } from "../shared/modal-pane.js";
import { pickerPolicy } from "../daemon/picker-policy.js";

const log = pino({ level: "silent" });
const mkCfg = () => ConfigSchema.parse({ bot: { botId: "t", secret: "t" }, defaultChat: "user:tester", approval: {
  mode: "skip_all", matcher: ".*", batchCoalesceMs: 0, longPollSec: 30,
} });
const cfg = mkCfg();

// ── 默认值: 强推 + 删远程分支; 每条 JSON 形态 ≤120 (/config/get 数组项在 120 处截断, lisct 门要逐字读回)
assert.deepEqual(cfg.approval.skipAll.keepCardPatterns, [KEEP_CARD_FORCE_PUSH, KEEP_CARD_DELETE_REMOTE]);
for (const p of cfg.approval.skipAll.keepCardPatterns) assert.ok(JSON.stringify(p).length <= 120, `default pattern too long: ${p}`);

// ── 纯判定 (不看 mode)
const hit = (command: string, c = cfg) => keepCardOf(c, "Bash", { command });
for (const cmd of [
  "git push --force origin main", "git push --force-with-lease origin HEAD:refs/heads/probe",
  "git push --force-with-lease=main:2bb19180 origin 23c8b7d7:main", "git push -f origin main", "git push -uf origin x",
  "git push origin +main", "git -C /x push --force origin main", "bin/mx 'git push --force-with-lease=main:2bb19180 origin 23c8b7d7:main'",
  "git push origin --delete old", "git push -d origin old", "cd /x && git push --force-if-includes origin main",
]) assert.ok(hit(cmd), `应命中: ${cmd}`);
for (const cmd of [
  "git push origin main", "git push -u origin feature", "git push --dry-run origin main", "git commit -m x",
  "git worktree remove --force /x", "git push origin main && git worktree remove --force /x", "git status", "ls --force",
]) assert.equal(hit(cmd), undefined, `不应命中: ${cmd}`);
assert.equal(keepCardOf({ ...cfg, approval: { ...cfg.approval, skipAll: { keepCardPatterns: [] } } } as typeof cfg, "Bash", { command: "git push -f" }), undefined, "[] = 全放");

// ── picker 路径 (CodeBuddy 原生框): skip_all 下强推仍是 manual + 危险单次卡, 普通命令照放
const frame = (command: string) => `
╭──────────────────────────────────────────╮
│ Confirm · @worker                        │
│ toolName: "Bash"                          │
│ params: ${JSON.stringify({ command })}      │
│ Would you like to proceed?               │
│ ❯ 1. Yes                                 │
│   3. No                                  │
╰──────────────────────────────────────────╯`;
const pForce = pickerPolicy(cfg, "codebuddy", parseConfirmContext(frame("git push --force origin main")), false);
assert.equal(pForce.decision, "manual");
assert.ok(pForce.danger && pForce.forceSingle);
const pPlain = pickerPolicy(cfg, "codebuddy", parseConfirmContext(frame("git status")), false);
assert.equal(pPlain.decision, "allow");
assert.equal(pPlain.reason, "skip_all");

// ── hook 路径 (/approve)
class Client extends EventEmitter {
  isConnected = true;
  cards: any[] = [];
  async sendMessage(_t: string, m: any): Promise<any> { if (m.template_card) this.cards.push(m.template_card); return {}; }
  async updateTemplateCard(): Promise<void> {}
}
const client = new Client();
const handler = makeApproveHandler({ cfg, log, client: client as unknown as WSClient, getMirrorTarget: () => "user:tester#t" });
const server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://localhost"), {} as never); });
const root = mkdtempSync(join(tmpdir(), "wezard-keepcard-"));
const sock = join(root, "d.sock");
await new Promise<void>((r) => server.listen(sock, r));
const post = (body: unknown): Promise<any> => new Promise((resolve, reject) => {
  const req = request({ socketPath: sock, path: "/approve", method: "POST", headers: { "content-type": "application/json" } }, (res) => {
    let raw = ""; res.on("data", (c) => { raw += c; }); res.on("end", () => resolve(JSON.parse(raw)));
  });
  req.on("error", reject);
  req.end(JSON.stringify(body));
});
const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(cond(), what);
};
const bash = (id: string, command: string) => ({ session_id: id, tool_name: "Bash", tool_input: { command }, cwd: "/tmp" });

// ① 不命中 → 照旧 skip_all 放行, 不发卡
const plain = await post(bash("s-plain", "git push origin main"));
assert.equal(plain.decision, "allow");
assert.equal(plain.reason, "skip_all");
assert.equal(client.cards.length, 0);

// ② 命中 (带 allowPatterns 豁免也不放过) → 发卡并挂起, 点允许才放行
cfg.approval.danger.allowPatterns = ["git push"];
const forced = post(bash("s-force", "git push --force-with-lease origin HEAD:refs/heads/probe-x"));
await until(() => client.cards.length === 1, "强推在 skip_all 下仍发卡");
const [pend] = listPending();
assert.equal(pend!.meta.forceSingle, true, "单次确认: 不进合流 / ⏱窗口 / 缓存");
assert.equal(pend!.meta.hardCard, true);
assert.ok(pend!.meta.danger?.includes("git 强推"), `卡上写明原因: ${pend!.meta.danger}`);
resolvePending(pend!.reqId, "allow");
assert.equal((await forced).decision, "allow");
cfg.approval.danger.allowPatterns = [];

// ③ 点拒绝 → deny
const denied = post(bash("s-deny", "git push -f origin main"));
await until(() => client.cards.length === 2, "第二张卡");
resolvePending(listPending()[0]!.reqId, "deny");
assert.equal((await denied).decision, "deny");

// ④ 清单改成 [] (热生效, 同一个 cfg 对象) → 强推也放行; 改成自定义 → 按自定义
cfg.approval.skipAll.keepCardPatterns = [];
assert.equal((await post(bash("s-empty", "git push --force origin main"))).reason, "skip_all");
cfg.approval.skipAll.keepCardPatterns = ["\\bterraform\\s+apply\\b"];
const tf = post(bash("s-tf", "terraform apply -auto-approve"));
await until(() => client.cards.length === 3, "自定义清单命中发卡");
resolvePending(listPending()[0]!.reqId, "allow");
assert.equal((await tf).decision, "allow");
assert.equal((await post(bash("s-tf2", "git push --force origin main"))).reason, "skip_all", "自定义清单覆盖默认");
cfg.approval.skipAll.keepCardPatterns = [KEEP_CARD_FORCE_PUSH, KEEP_CARD_DELETE_REMOTE];

// ⑤ 不在 skip_all (danger 档): 强推走原有 danger 卡 (行为不变); 切到 skip_all 时 releaseForSkipAll 不放行它
cfg.approval.mode = "danger";
const parked = post(bash("s-parked", "git push --force origin main"));
const plainDanger = post(bash("s-vol", "docker volume rm data"));
await until(() => client.cards.length === 5, "danger 档两张危险卡");
cfg.approval.mode = "skip_all";
const released = await releaseForSkipAll({ client: client as unknown as WSClient, log });
assert.equal(released, 1, "只放行 docker volume rm 那张, 强推卡 (keepCard) 不放");
assert.equal((await plainDanger).decision, "allow");
assert.equal(listPending().length, 1, "强推卡仍挂着");
resolvePending(listPending()[0]!.reqId, "deny");
assert.equal((await parked).decision, "deny");

server.close();
rmSync(root, { recursive: true, force: true });
console.log("ok    skip-all-keepcard");
process.exit(0);
