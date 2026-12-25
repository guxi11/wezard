// rolepage chatdetail 滚动位置回归: 轮询回包窗口滑动 (新消息把最老的几条挤出 limit) 时,
// 正在看的视口内容不许被顶走 —— 旧头留在页上、锚行在原位; 贴底仍跟随新内容。
//
// 起一个本地 http 服务 (最小 fixture 的 /api/room + 真实的 web/chat.js), 用 playwright 打开 /role。
// 跑法: NODE_PATH=<装了 playwright 的 node_modules> node tests/rolepage-scroll-window.dom.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) {
  console.log("rolepage-scroll-window.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
// 与线上同一份脚本: chatScript() = 注入的 WZ + web/chat.js (chat.js 取默认头像要靠 WZ.tierEmoji); TS 借 tsx 跑一次拿正文。
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

const A = "w" + "1".padStart(12, "0"), G = "chat:wrG", ROLE = "chat:wrG#a", T0 = Date.now() - 3600_000;
const who = () => ({ kind: "wizard", id: A });
const mkMsg = (seq) => ({
  id: "sw." + seq, seq, at: T0 + seq * 1000, room: G, author: who(), authorName: "alice", ord: 1, speak: "member",
  kind: "say", text: ("第 " + seq + " 条消息 ") + "内容内容内容内容内容内容内容内容内容内容".repeat(4), origin: "tool",
});
// 服务端一页 = 最近 60 条: 每来一个 /api/room 请求就多一条新消息, 最老的那条被挤出窗口。
const live = Array.from({ length: 60 }, (_, i) => mkMsg(i + 1));
let polls = 0;
// 服务端下发的 room 分类 (shared/room-class.ts) 的夹具版: 旧 kind 值 → { kind(语义), transport, kindLabel, kindShort }。
const SEM = {
  "wecom-group": { kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群" },
  "wecom-dm": { kind: "direct", transport: "wecom", kindLabel: "企微单聊", kindShort: "单聊" },
  "topic-post": { kind: "thread", transport: "wecom", kindLabel: "帖子", kindShort: "帖子" },
  channel: { kind: "container", transport: "wecom", kindLabel: "频道", kindShort: "群" },
  dm: { kind: "dm", kindLabel: "wizard 两人会话", kindShort: "room" },
  adhoc: { kind: "adhoc", kindLabel: "临时多人 room", kindShort: "room" },
};
const roomFact = () => ({ id: G, ...SEM["wecom-group"], title: "", bound: true, host: who(), members: [{ who: who(), name: "alice", via: "founder", since: 1, ord: 1, host: true }], openDuties: 0, last: { seq: live[live.length - 1].seq, at: live[live.length - 1].at } });
const WORLD = { ok: true, at: Date.now(), base: G, self: ROLE, rooms: [roomFact()], uidTargets: { [A]: ROLE }, nodes: [{ target: ROLE, kind: "wizard", uid: A, name: "alice", label: "alice", base: G, tag: "a", chat: "群G", busy: false, alive: true, lastTs: T0 + 60000, rels: [] }], plans: [], schedules: [], channels: [], chatNames: { [G]: "群G" }, names: { [A]: "alice" }, humanNames: {}, degraded: false };
const CARD = { ok: true, at: Date.now(), role: { id: ROLE, kind: "wizard", name: "alice", label: "alice", description: "", cwd: "/w", alive: true, busy: false, clones: [], spawns: [] }, uid: A, ledger: true, sessions: [], session: "all", plans: [], schedules: [], stats: undefined, charter: null };

const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") return send("application/json", JSON.stringify(WORLD));
  if (u.pathname === "/api/wizard") return send("application/json", JSON.stringify(CARD));
  if (u.pathname === "/api/room") {
    if (polls++ > 0) live.push(mkMsg(live[live.length - 1].seq + 1));
    const page = live.slice(-60);
    return send("application/json", JSON.stringify({
      ok: true, at: Date.now(), room: roomFact(), label: "群G", createdAt: T0,
      members: [{ id: A, kind: "wizard", name: "alice", label: "alice", via: "founder", ord: 1, since: 1, host: true, lastAt: T0 + 60000 }],
      duties: [], verdicts: [], notes: [], msgs: page, total: live.length, ...(live.length > 60 ? { earlier: page[0].id } : {}),
    }));
  }
  res.statusCode = 404; res.end("no");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;

const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent(ROLE) + "&room=" + encodeURIComponent(G), { waitUntil: "load" });
  await page.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg").length === 60, null, { timeout: 8000 });
  await page.waitForTimeout(500);
  const snap = () => page.evaluate(() => {
    const t = document.querySelector("#thread"), rows = [...document.querySelectorAll("#thread-in .rv-msg")];
    const boxTop = t.getBoundingClientRect().top;
    const a = rows.find((r) => r.getBoundingClientRect().bottom > boxTop + 1);
    return { id: a && a.getAttribute("data-id"), off: a ? Math.round(a.getBoundingClientRect().top - boxTop) : null,
      top: t.scrollTop, dist: Math.round(t.scrollHeight - t.scrollTop - t.clientHeight), h: t.scrollHeight,
      first: rows[0] && rows[0].getAttribute("data-id"), last: rows[rows.length - 1] && rows[rows.length - 1].getAttribute("data-id"), rows: rows.length };
  });

  // 1) 滚到中间读: 回包每 4s 滑一次窗口, 视口顶上的那一条必须还在原位, 旧头留在页上, 新消息接在尾部。
  await page.evaluate(() => { const t = document.querySelector("#thread"); t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 2); });
  await page.waitForTimeout(200);
  const mid0 = await snap();
  await page.waitForTimeout(10500);
  const mid1 = await snap();
  assert.ok(mid1.rows > mid0.rows, "窗口滑动后新消息接进来了: " + mid0.rows + " → " + mid1.rows);
  assert.equal(mid1.id, mid0.id, "视口顶上的消息还是同一条: " + mid0.id + " → " + mid1.id);
  assert.ok(Math.abs(mid1.off - mid0.off) <= 2, "那条消息在视口里的位置没动: " + mid0.off + " → " + mid1.off);
  assert.ok(Math.abs(mid1.top - mid0.top) <= 2, "scrollTop 没动: " + mid0.top + " → " + mid1.top);
  assert.equal(mid1.first, mid0.first, "被挤出服务端窗口的旧消息仍留在页上: " + mid0.first + " → " + mid1.first);
  assert.notEqual(mid1.last, mid0.last, "尾部跟随新消息");

  // 2) 停在最顶上读: 顶上第一条不能被滑走, scrollTop 保持 0。
  await page.evaluate(() => { document.querySelector("#thread").scrollTop = 0; });
  await page.waitForTimeout(200);
  const top0 = await snap();
  await page.waitForTimeout(9500);
  const top1 = await snap();
  assert.equal(top1.top, 0, "在顶部时刷新后仍停在 0: " + top1.top);
  assert.equal(top1.first, top0.first, "顶上第一条仍留在页上: " + top0.first + " → " + top1.first);
  assert.ok(top1.rows > top0.rows, "顶部期间新消息也在累积: " + top0.rows + " → " + top1.rows);

  // 3) 贴底: 新消息进来继续跟随到底。
  await page.evaluate(() => { const t = document.querySelector("#thread"); t.scrollTop = t.scrollHeight; });
  await page.waitForTimeout(5500);
  const bot = await snap();
  assert.ok(bot.dist <= 2, "贴底时刷新后仍贴底: 距底 " + bot.dist + "px");
  assert.equal(errs.length, 0, "页面没有脚本错误: " + errs.join(" / "));
  console.log("rolepage-scroll-window.dom: OK (" + mid0.rows + "→" + mid1.rows + " 行, 窗口滑动 " + (polls - 1) + " 次)");
} finally {
  await browser.close().catch(() => {});
  server.close();
}
