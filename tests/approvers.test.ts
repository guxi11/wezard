// approval.approvers 点击闸 (agentteam P2-cut-cards): 不配 = 谁点都算 (今天的行为); 配了 = 不在名单的点击不生效、卡不变、回一句可见的拒绝。
//   1. 纯函数: principalOf / approverAllowed (企微裸 id ≡ user: ≡ wecom:; feishu: / slack: 带前缀匹配; chat: 之类是发卡去处不是人)
//   2. makeApprovalActionHandler (假 CardPort): 审批卡 / 批量卡 / askq / 计划 / 确认 / 取消窗口 都被拦, 展开完整命令与终态再点不拦; 拒绝通知 30s 同人同卡只回一次
//   3. /ask 的点击处理 (makeAskActionHandler)
//   4. 端到端 (企微适配器 + 假 WSClient): 真实点击帧 → 被拦: 卡不改、pending 不解、点击人单聊收到拒绝; 名单内的人点 → 放行并改卡
//   5. 微信用户 (actor = 裸 chatId `wx_…`) 能对上 `weixin:wx_x` / 裸 `wx_x` / `user:wx_x` / `chat:wx_x` 名单项
//   6. Codex hook 审查卡: 授信 / 跳过过同一个 makeClickGuard, 「查看 hooks」只读不过闸 (mirror-bridge 源码里的闸位置钉住)
//   7. CardPort 不替卡截断: 批量卡标题带会话名可超 38, 真实批量流程发出的标题逐字不被截
// 运行: npx tsx tests/approvers.test.ts
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { ConfigSchema, type Config } from "../shared/config.js";
import type { Card, CardAction, OutMsg, SendResult } from "../shared/transport.js";
import { daemonRequest } from "../shared/daemon-client.js";
import { approverAllowed, cardPortOfClient, makeClickGuard, principalOf, type CardPort } from "../daemon/card-port.js";
import { installApprovalEventListener, makeApprovalActionHandler, makeApproveHandler } from "../daemon/approval.js";
import { makeAskActionHandler } from "../daemon/ask.js";
import { createPending, drainForReload } from "../daemon/pending.js";
import { FakeWecomClient } from "./support/fake-wecom-client.js";

const log = pino({ level: "silent" });
const cfgOf = (approvers: string[] = []): Config =>
  ConfigSchema.parse({ bot: { botId: "t", secret: "t" }, defaultChat: "user:tester", approval: { approvers }, daemon: { stateDir: join(mkdtempSync(join(tmpdir(), "approvers-")), "state") } });

// ── 1. 纯函数 ────────────────────────────────────────────────────────────────
{
  assert.equal(principalOf("alice"), "wecom:alice");
  assert.equal(principalOf("user:alice"), "wecom:alice");
  assert.equal(principalOf("wecom:alice"), "wecom:alice");
  assert.equal(principalOf("user:alice#tag"), "wecom:alice", "#slot 剥掉");
  assert.equal(principalOf("user:alice~b2"), "wecom:alice", "副机器人后缀剥掉");
  assert.equal(principalOf("feishu:ou_1"), "feishu:ou_1");
  assert.equal(principalOf("slack:U1"), "slack:U1");
  for (const dest of ["chat:wrABC", "topic:T/P", "dm:a|b", "adhoc:x", "me:alice", "", "  "]) assert.equal(principalOf(dest), undefined, `不是人: ${dest}`);

  // 不配 / 只有群目的地 = 不限
  assert.equal(approverAllowed([], "anyone"), true, "不配不拦");
  assert.equal(approverAllowed([], ""), true, "不配连空 actor 也不拦");
  assert.equal(approverAllowed(["chat:wrABC"], "anyone"), true, "名单里没有「人」= 不限 (群目的地不能拿来锁死所有人)");
  // 配了: 只放名单里的人
  assert.equal(approverAllowed(["user:alice"], "alice"), true);
  assert.equal(approverAllowed(["alice"], "alice"), true, "裸 userid 视同 wecom");
  assert.equal(approverAllowed(["wecom:alice"], "alice"), true);
  assert.equal(approverAllowed(["user:alice"], "mallory"), false);
  assert.equal(approverAllowed(["user:alice"], ""), false, "配了名单, 没有点击人 id = 不放");
  assert.equal(approverAllowed(["user:alice", "chat:wrABC"], "alice"), true);
  assert.equal(approverAllowed(["user:alice", "chat:wrABC"], "mallory"), false, "群目的地不让群里的人通过");
  // 带前缀匹配: 飞书 / Slack 的点击人 id 带命名空间, 与企微同名 id 互不相认
  assert.equal(approverAllowed(["feishu:ou_1"], "feishu:ou_1"), true);
  assert.equal(approverAllowed(["feishu:ou_1"], "ou_1"), false, "企微裸 id 不是飞书 open_id");
  assert.equal(approverAllowed(["feishu:ou_1"], "slack:ou_1"), false);
  assert.equal(approverAllowed(["ou_1"], "feishu:ou_1"), false, "名单里的裸 id 是企微的, 不放行飞书同名");
  assert.equal(approverAllowed(["slack:U1", "user:alice"], "slack:U1"), true);
  assert.equal(approverAllowed(["feishu:OU_1"], "feishu:ou_1"), false, "open_id 区分大小写");
  // 微信: 点击人 id 是裸 chatId `wx_…` (weixin-port / 微信适配器都不加命名空间), 不能被当成企微 userid
  assert.equal(principalOf("wx_abc"), "weixin:wx_abc", "裸 wx_ 归微信");
  assert.equal(principalOf("weixin:wx_abc"), "weixin:wx_abc");
  assert.equal(principalOf("user:wx_abc"), "weixin:wx_abc");
  assert.equal(principalOf("chat:wx_abc"), "weixin:wx_abc", "微信一人一个 chat:wx_…, 它指的就是这个人");
  assert.equal(principalOf("chat:wrABC"), undefined, "企微群仍不是人");
  for (const entry of ["weixin:wx_abc", "wx_abc", "user:wx_abc", "chat:wx_abc"]) {
    assert.equal(approverAllowed([entry], "wx_abc"), true, `名单项 ${entry} ↔ 微信点击人 wx_abc`);
    assert.equal(approverAllowed([entry], "wx_other"), false, `名单项 ${entry} 不放别的微信人`);
    assert.equal(approverAllowed([entry], "abc"), false, `名单项 ${entry} 不放企微同尾 id`);
  }
  assert.equal(approverAllowed(["user:alice"], "wx_abc"), false, "配了企微名单, 微信点击人不在其内");
  assert.equal(approverAllowed(["user:alice", "wx_abc"], "wx_abc"), true, "混合名单");
  console.log("  ✓ approvers: 规范化 / 不配不拦 / 配了拦非名单 / 带前缀匹配");
}

// ── 2. 点击处理 (假 CardPort) ────────────────────────────────────────────────
interface Rec { updates: Array<{ on: CardAction; card: Card }>; sends: Array<{ room: string; m: OutMsg }>; replies: Array<{ on: CardAction; m: OutMsg }> }
const fakePort = (): CardPort & Rec => {
  const rec: Rec = { updates: [], sends: [], replies: [] };
  const ok: SendResult = { ok: true };
  return Object.assign(rec, {
    sendCard: async () => ok,
    send: async (room: string, m: OutMsg) => { rec.sends.push({ room, m }); return ok; },
    updateCard: async (on: CardAction, card: Card) => { rec.updates.push({ on, card }); return true; },
    replyAt: async (on: CardAction, m: OutMsg) => { rec.replies.push({ on, m }); return ok; },
    reachable: () => true,
  });
};
const action = (card: string, key: string, actor: string, over: Partial<CardAction> = {}): CardAction => ({
  transport: "wecom", card, key, selections: [], actor, at: Date.now(), addr: { kind: "direct", chat: actor }, handle: { transport: "wecom", data: {} }, ...over,
});
const seed = (): { reqId: string; settled: () => string } => {
  const { reqId, promise } = createPending({
    meta: { kind: "approval", createdAt: Date.now(), toolName: "Bash", toolInput: { command: "echo hi" }, cwd: "/w/proj", sessionId: "sid-12345678", chatKey: "user:tester#probe", transcriptTail: "" },
    timeoutMs: 60_000,
  });
  let v = "pending";
  promise.then((d) => { v = String(d); }, () => { v = "rejected"; });
  return { reqId, settled: () => v };
};
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

{
  // 配了名单 [alice]
  const cfg = cfgOf(["user:alice"]);
  const port = fakePort();
  const act = makeApprovalActionHandler({ cards: port, log, cfg });

  // 非名单人点 ✅: pending 不解、卡不变 (没有 updateCard)、点击人收到一句拒绝
  const a = seed();
  await act(action(a.reqId, `${a.reqId}|allow`, "mallory"));
  await tick();
  assert.equal(a.settled(), "pending", "非名单人点击不生效");
  assert.equal(port.updates.length, 0, "卡不变");
  assert.equal(port.replies.length, 1, "点击人收到一句可见的拒绝");
  assert.match(String(port.replies[0]!.m.md), /mallory.*不在审批人名单/);
  assert.equal(port.replies[0]!.on.addr?.kind, "direct");

  // 同卡同人 30s 内再点: 仍不生效, 但不重复刷屏
  await act(action(a.reqId, `${a.reqId}|deny`, "mallory"));
  assert.equal(port.replies.length, 1, "同卡同人 30s 只回一次");
  // 换个人 / 换张卡会再回一次
  await act(action(a.reqId, `${a.reqId}|deny`, "eve"));
  assert.equal(port.replies.length, 2);

  // 名单内的人点 ✅ (bare userid 与 user:alice 同一个人): 放行 + 改卡
  await act(action(a.reqId, `${a.reqId}|allow`, "alice"));
  await tick();
  assert.equal(a.settled(), "allow");
  assert.equal(port.updates.length, 1, "名单内点击照常改卡");
  assert.equal(port.updates[0]!.card.buttons?.[0]?.label, "✅ 已通过");

  // 其余会改状态的卡型: 批量 / askq / 计划 / 确认 / 取消窗口 —— 非名单人一律不生效
  const b = seed();
  const before = { u: port.updates.length, r: port.replies.length };
  for (const key of [`B|nobatch|allow`, `ASKQ|${b.reqId}|submit`, `PLAN|${b.reqId}|approve`, `CONFIRM|${b.reqId}|yes`, `cancel_window:user:tester#probe`, `${b.reqId}|allow_always`]) {
    await act(action(b.reqId, key, "mallory"));
  }
  await tick();
  assert.equal(b.settled(), "pending", "各卡型的会改状态的点击都被拦");
  assert.equal(port.updates.length, before.u, "被拦的点击不改任何卡");
  assert.equal(port.replies.length, before.r + 1, "同卡同人 30s 内合并成一次回复");

  // 不拦: 展开完整命令 (纯展示) 与终态再点 (noop)
  const fx = port.sends.length;
  await act(action(b.reqId, `FULLCMD|${b.reqId}`, "mallory"));
  await tick();
  assert.ok(port.sends.length > fx, "「展开完整命令」纯展示, 不拦 (detail 过期也会回一句)");
  const r0 = port.replies.length;
  await act(action(b.reqId, `noop:${b.reqId}`, "mallory"));
  assert.equal(port.replies.length, r0, "noop 终态再点没有业务效果, 不拦也不回");

  // 不配名单: 谁点都算 (今天的行为), 不回任何拒绝
  const open = fakePort();
  const actOpen = makeApprovalActionHandler({ cards: open, log, cfg: cfgOf() });
  const c = seed();
  await actOpen(action(c.reqId, `${c.reqId}|deny`, "mallory"));
  await tick();
  assert.equal(c.settled(), "deny", "不配 approvers: 任何人点击都生效");
  assert.equal(open.replies.length, 0);
  assert.equal(open.updates.length, 1);

  // 名单热改: 闸每次现读 cfg
  const hot = cfgOf();
  const hp = fakePort();
  const actHot = makeApprovalActionHandler({ cards: hp, log, cfg: hot });
  const d = seed();
  hot.approval.approvers = ["feishu:ou_9"];
  await actHot(action(d.reqId, `${d.reqId}|allow`, "alice"));
  await tick();
  assert.equal(d.settled(), "pending", "热配置: 配上名单后立刻生效");
  await actHot(action(d.reqId, `${d.reqId}|allow`, "feishu:ou_9", { transport: "feishu" }));
  await tick();
  assert.equal(d.settled(), "allow", "飞书点击人 feishu:ou_9 在名单里");
  assert.equal(hp.updates[0]?.on.transport, "feishu", "改卡按点击带来的传输走");

  // 拒绝通知的节流用注入时钟验证 (30s 窗)
  let t = 1_000;
  const gp = fakePort();
  const guard = makeClickGuard(cfgOf(["alice"]), gp, log, () => t);
  assert.equal(await guard(action("c1", "k", "bob")), false);
  t += 29_000; assert.equal(await guard(action("c1", "k", "bob")), false);
  assert.equal(gp.replies.length, 1);
  t += 2_000; assert.equal(await guard(action("c1", "k", "bob")), false);
  assert.equal(gp.replies.length, 2, "过了 30s 再回");
  assert.equal(await guard(action("c1", "k", "alice")), true);
  // 点击没带地址: 拒绝照样生效, 只是没处回话 (不抛)
  assert.equal(await guard({ ...action("c2", "k", "bob"), addr: undefined as never }), false);
  console.log("  ✓ 点击处理: 审批 / 批量 / askq / 计划 / 确认 / 取消窗口被拦 · 展开完整命令与 noop 不拦 · 不配不拦 · 热配置 · 飞书前缀 · 通知节流");
}

// ── 3. /ask ────────────────────────────────────────────────────────────────
{
  const port = fakePort();
  const act = makeAskActionHandler({ cards: port, log, cfg: cfgOf(["user:alice"]) });
  const mk = () => createPending({ meta: { kind: "generic", createdAt: Date.now() }, timeoutMs: 60_000 });
  const p = mk(); let got = "pending"; p.promise.then((d) => { got = String(d); }, () => undefined);
  await act(action(p.reqId, `ASK|${p.reqId}|yes`, "mallory"));
  await tick();
  assert.equal(got, "pending", "/ask 点击也过 approvers 闸");
  assert.equal(port.replies.length, 1);
  await act(action(p.reqId, `ASK|${p.reqId}|yes`, "alice"));
  await tick();
  assert.equal(got, "yes");
  await act(action("x", "FULLCMD|x", "mallory")); // 别的卡的 key: 它不管, 也不回拒绝
  assert.equal(port.replies.length, 1);
  // cfg 必传 (类型层面; 缺了 = 闸没装), 不配名单 = 谁点都算
  const q = mk(); let got2 = "pending"; q.promise.then((d) => { got2 = String(d); }, () => undefined);
  await makeAskActionHandler({ cards: fakePort(), log, cfg: cfgOf() })(action(q.reqId, `ASK|${q.reqId}|no`, "mallory"));
  await tick();
  assert.equal(got2, "no");
  console.log("  ✓ /ask: 点击过 approvers 闸 · 别的卡的 key 不管 · 不配名单不拦");
}

// ── 4. 端到端: 企微适配器 + 假 WSClient ─────────────────────────────────────
{
  const client = new FakeWecomClient();
  const cfg = cfgOf(["user:alice"]);
  installApprovalEventListener(client.asClient(), log, cfg);
  const a = seed();
  const click = (userid: string, key: string, chattype: "single" | "group" = "single"): void => {
    client.emit("event.template_card_event", {
      headers: { req_id: `ck-${userid}` },
      body: { ...(chattype === "group" ? { chatid: "wrG", chattype } : { chattype }), from: { userid }, event: { template_card_event: { event_key: key, task_id: a.reqId } } },
    });
  };
  click("mallory", `${a.reqId}|allow`);
  await tick(); await tick();
  assert.equal(a.settled(), "pending", "真实点击帧: 非名单人不生效");
  assert.equal(client.updates.length, 0, "卡没被改");
  const notice = client.sent.at(-1);
  assert.equal(notice?.chat, "mallory", "单聊点击 → 拒绝回到点击人的单聊");
  assert.match(String(notice?.body.markdown?.content), /不在审批人名单/);
  client.sent.length = 0;
  click("eve", `${a.reqId}|allow`, "group");
  await tick(); await tick();
  assert.equal(client.sent.at(-1)?.chat, "wrG", "群里点击 → 拒绝回到那个群");
  click("alice", `${a.reqId}|allow`);
  await tick(); await tick();
  assert.equal(a.settled(), "allow", "名单内的人点击放行");
  assert.equal(client.updates.length, 1, "并按 5s 窗口原地改卡");
  assert.equal((client.updates[0]!.card as { task_id: string }).task_id, a.reqId);
  console.log("  ✓ 端到端 (企微适配器): 非名单点击 卡不变 + 单聊 / 群里收到拒绝; 名单内点击放行并改卡");
}

// ── 5. 微信用户点击 (actor = 裸 chatId) ─────────────────────────────────────
{
  const port = fakePort();
  const act = makeApprovalActionHandler({ cards: port, log, cfg: cfgOf(["weixin:wx_me"]) });
  const a = seed();
  await act(action(a.reqId, `${a.reqId}|allow`, "wx_other", { transport: "weixin", addr: { kind: "group", chat: "wx_other" } }));
  await tick();
  assert.equal(a.settled(), "pending", "别的微信人被拦");
  assert.equal(port.replies.length, 1);
  await act(action(a.reqId, `${a.reqId}|allow`, "wx_me", { transport: "weixin", addr: { kind: "group", chat: "wx_me" } }));
  await tick();
  assert.equal(a.settled(), "allow", "名单里的微信用户能点过");
  assert.equal(port.updates[0]?.on.transport, "weixin");
  // 企微名单不放微信人 (反过来也一样)
  const p2 = fakePort();
  const act2 = makeApprovalActionHandler({ cards: p2, log, cfg: cfgOf(["user:alice"]) });
  const b = seed();
  await act2(action(b.reqId, `${b.reqId}|allow`, "wx_me", { transport: "weixin" }));
  await tick();
  assert.equal(b.settled(), "pending");
  console.log("  ✓ 微信: 裸 chatId 点击人对得上 weixin: / 裸 wx_ 名单项, 不串企微");
}

// ── 6. Codex hook 审查卡 ─────────────────────────────────────────────────────
// 审查卡的 builder / 点击处理都在 MirrorBridge 闭包里 (要真 codex pane 才走得到), 这里钉住闸的位置: 同一个 makeClickGuard,
// 在「授信 / 跳过」分支里、置 busy 与任何改卡 / 授信动作之前; 「review」(只读) 的分支在闸之前直接返回。
{
  const src = readFileSync(new URL("../daemon/mirror-bridge.ts", import.meta.url), "utf8");
  assert.match(src, /import \{ (?:cardPortOfRegistry, )?makeClickGuard \} from "\.\/card-port\.js";/, "复用 card-port 的 makeClickGuard, 不另写一个");
  assert.equal((src.match(/makeClickGuard\(/g) ?? []).length, 1, "mirror-bridge 里只有一处造闸");
  const fn = src.slice(src.indexOf("const onHookReviewAction"));
  const iReview = fn.indexOf('if (action === "review")');
  const iReviewEnd = fn.indexOf("return;\n    }", iReview);
  const iGate = fn.indexOf("hookClickGuard(click)");
  const iKind = fn.indexOf('if (action !== "trust" && action !== "skip") return;');
  const iBusy = fn.indexOf("review.busy = true;");
  const iTrust = fn.indexOf("trustCodexHookSet(");
  assert.ok(iReview >= 0 && iReviewEnd > iReview && iKind > iReviewEnd, "review 分支先于闸返回 (只读不过闸)");
  assert.ok(iGate > iKind && iGate < iBusy && iBusy < iTrust, "闸在 trust / skip 的分支里, 先于 busy 标记与授信动作");
  assert.match(fn.slice(iGate - 20, iGate + 60), /if \(!\(await hookClickGuard\(click\)\)\) return;/, "不在名单 = 直接 return (卡不变)");
  // 闸本身就是前面测过的那个 (同卡同人 30s 一次回复 / 不配不拦 / 名单热读)
  const rp = fakePort();
  const guard = makeClickGuard(cfgOf(["user:alice"]), rp, log);
  const click = action("review-1", "codex-hook-review:review-1:submit", "mallory", { selections: [{ question: "action", ids: ["trust"] }] });
  assert.equal(await guard(click), false);
  assert.equal(await guard(action("review-1", "codex-hook-review:review-1:submit", "alice")), true);
  console.log("  ✓ Codex hook 审查卡: 授信 / 跳过过 makeClickGuard, 「查看 hooks」只读放行 (闸位置钉在源码里)");
}

// ── 7. CardPort 不替卡截断 ───────────────────────────────────────────────────
{
  // 7a. 端口层: 长标题 / 副标题 / 按钮原样发出 (截断是调用方的事)
  const fc = new FakeWecomClient();
  const port = cardPortOfClient(fc.asClient(), { cfg: cfgOf(), log });
  const long = (n: number): string => "字".repeat(n);
  const r = await port.sendCard("user:alice", { id: "t1", title: long(60), subtitle: long(600), buttons: [{ key: "k", label: long(40) }] });
  assert.equal(r.ok, true);
  const tpl = fc.sent.at(-1)!.body.template_card;
  assert.equal(tpl.main_title.title.length, 60, "标题不被端口截成 26 / 38");
  assert.equal(tpl.sub_title_text.length, 600);
  assert.equal(tpl.button_list[0].text.length, 40);

  // 7b. 真实批量流程: 会话名很长 → 批量卡标题 `${会话名} · Bash ×3` 远超 38, 线上逐字不截
  const longName = "averyveryverylongsessionnamethatgoesonandonandon";
  const bc = new FakeWecomClient();
  const bcfg = ConfigSchema.parse({
    bot: { botId: "t", secret: "t" }, defaultChat: "user:tester",
    approval: { mode: "all", matcher: ".*", batchCoalesceMs: 80, longPollSec: 30, fallbackOnError: "ask" },
    daemon: { stateDir: join(mkdtempSync(join(tmpdir(), "approvers-batch-")), "state") },
  });
  installApprovalEventListener(bc.asClient(), log, bcfg);
  const handler = makeApproveHandler({
    cfg: bcfg, log, client: bc.asClient(), getMirrorTarget: () => `user:tester#${longName}`, sleep: async () => undefined,
    nativeModal: { hasPane: () => false, answer: async () => ({ ok: false }), cancel: async () => ({ ok: false }) } as never,
  });
  const server = createServer((req, res) => { void handler(req, res, new URL(req.url ?? "/", "http://localhost"), {} as never); });
  const sock = join(mkdtempSync(join(tmpdir(), "approvers-sock-")), "b.sock");
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  const ps = [0, 1, 2].map((i) => daemonRequest("POST", "/approve", { socketPath: sock, body: { session_id: "sb", cwd: "/home/u/proj", tool_name: "Bash", tool_input: { command: `cat f${i}.txt` } }, timeoutMs: 20000 }));
  for (let i = 0; i < 200 && bc.sent.length === 0; i++) await new Promise((r2) => setTimeout(r2, 20));
  const bt = bc.sent.at(-1)!.body.template_card;
  assert.ok(bt.main_title.title.length > 38, `批量卡标题 ${bt.main_title.title.length} 字, 应超过 38`);
  assert.match(bt.main_title.title, new RegExp(`${longName}.* · Bash ×3$`), "批量卡标题逐字不截");
  // 点掉它, 让三个请求收口 (不留悬着的长轮询)
  bc.emit("event.template_card_event", { headers: { req_id: "ck" }, body: { from: { userid: "tester" }, event: { template_card_event: { event_key: `B|${bt.task_id}|deny`, task_id: bt.task_id } } } });
  await Promise.all(ps);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  console.log("  ✓ CardPort 不替卡截断: 长标题 / 副标题 / 按钮原样; 真实批量卡长会话名标题 > 38 逐字不截");
}

drainForReload();
console.log("approvers: all ok");
process.exit(0);
