// rolepage 的 DOM 验收: 节点数 = room 数 + 参与者数。
//
// 起一个本地 http 服务 (fixture 的 /api/* + 真实的 web/chat.js), 用 playwright 打开 /role,
// 数 SVG 里的 .rv-room / .rv-person。不碰线上 daemon / svr, 不改仓库依赖:
// playwright 不在 node_modules 里就跳过 (跑法: NODE_PATH=<任意装了 playwright 的 node_modules> node tests/room-graph.dom.mjs)。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { demoChannelWorld } from "./fixture-channel-world.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/** playwright 不是本仓库的依赖 (rolepage 的运行环境用不到它): 本机装了就直接用, 否则跳过。
 *  装了但在别处时给 WZ_PLAYWRIGHT_DIR=<那份 node_modules>。 */
const loadChromium = async () => {
  try { return (await import("playwright")).chromium; } catch { /* 本地没装 */ }
  const dir = process.env.WZ_PLAYWRIGHT_DIR;
  if (!dir) return undefined;
  try { return createRequire(join(dir, "noop.cjs"))("playwright").chromium; } catch { return undefined; }
};
const chromium = await loadChromium();
if (!chromium) {
  console.log("room-graph.dom: 跳过 (playwright 不在 node_modules; 需要时 WZ_PLAYWRIGHT_DIR 指向一份装了它的 node_modules)");
  process.exit(0);
}

const SHELL = readFileSync(join(root, "tests", "fixture-room-graph.html"), "utf8");
// 与线上同一份脚本: chat-render 的 chatScript() = 注入的 WZ (发言头原子 + 档位 emoji) + web/chat.js —— chat.js 取默认头像 / 图例 emoji 要靠 WZ.tierEmoji,
// 单读 web/chat.js 会缺它。chatScript 是 TS, 借 tsx 跑一次拿正文 (tsx 与 playwright 同是 devDependency)。
const APP = execFileSync(process.execPath, ["--import", "tsx", "-e", 'import { chatScript } from "./shared/chat-render.ts"; process.stdout.write(chatScript().body);'], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });

// ── fixture 负载 (与 tests/room-view-api.test.ts 同形) ─────────────────
const A = "w" + "1".padStart(12, "0"), B = "w" + "2".padStart(12, "0");
const G = "chat:wrG", DM = "dm:" + [A, B].sort().join("|");
const who = (kind, id) => ({ kind, id });
// 服务端下发的 room 分类 (shared/room-class.ts) 的夹具版: 旧 kind 值 → { kind(语义), transport, kindLabel, kindShort }。
const SEM = {
  "wecom-group": { kind: "group", transport: "wecom", kindLabel: "企微群", kindShort: "群" },
  "wecom-dm": { kind: "direct", transport: "wecom", kindLabel: "企微单聊", kindShort: "单聊" },
  "topic-post": { kind: "thread", transport: "wecom", kindLabel: "帖子", kindShort: "帖子" },
  channel: { kind: "container", transport: "wecom", kindLabel: "频道", kindShort: "群" },
  dm: { kind: "dm", kindLabel: "成员两人会话", kindShort: "room" },
  adhoc: { kind: "adhoc", kindLabel: "临时多人 room", kindShort: "room" },
};
const roomFact = (id, kind, members, host, at = T0 + 5000) => ({ id, ...SEM[kind], title: "", bound: id === G, host, members, openDuties: 0, last: { seq: 1, at } });
// 时间用「刚才」—— rolepage 默认时间范围 2d, 下面另一间 3 天前的 room 只在「全部」下出现。
const T0 = Date.now() - 60_000;
const msgs = [
  { id: "aa000001.1", seq: 1, at: T0 + 1000, room: G, author: who("human", "U1"), authorName: "张三", ord: 3, speak: "human", kind: "say", text: "谁来搭把手", origin: "inbound", wakeTo: [who("wizard", A)] },
  { id: "aa000001.2", seq: 2, at: T0 + 2000, room: G, author: who("wizard", A), authorName: "alice", ord: 1, speak: "member", kind: "reply", text: "我来", to: undefined, re: ["aa000001.1"], status: "done", origin: "tool", turn: "t1" },
  { id: "aa000001.3", seq: 3, at: T0 + 3000, room: G, author: who("wizard", A), authorName: "alice", ord: 1, speak: "member", kind: "ask", text: "查一下配置", to: [who("wizard", B)], origin: "tool", turn: "t1" },
  { id: "aa000001.4", seq: 4, at: T0 + 4000, room: G, author: who("wizard", B), authorName: "bob", ord: 2, speak: "member", kind: "reply", text: "查完了", re: ["aa000001.3"], status: "done", origin: "tool", turn: "t2" },
  { id: "bb000002.1", seq: 1, at: T0 + 5000, room: DM, author: who("wizard", B), authorName: "bob", ord: 2, speak: "member", kind: "say", text: "私聊一句", origin: "tool", turn: "t2" },
];
const HM = "user:U1";
const OLD = "chat:wrOld";   // 3 天前有动静: 默认 2d 不画, 选「全部」才出来
const ROOMS = [
  roomFact(G, "wecom-group", [
    { who: who("wizard", A), name: "alice", via: "founder", since: 1, ord: 1, host: true },
    { who: who("wizard", B), name: "bob", via: "invite", since: 2, ord: 2, host: false },
    { who: who("human", "U1"), name: "张三", via: "inbound", since: 3, ord: 3, host: false },
  ], who("wizard", A)),
  roomFact(DM, "dm", [
    { who: who("wizard", A), name: "alice", via: "founder", since: 4, ord: 1, host: true },
    { who: who("wizard", B), name: "bob", via: "invite", since: 5, ord: 2, host: false },
  ], who("wizard", A)),
  roomFact(OLD, "wecom-group", [
    { who: who("human", "U2"), name: "李四", via: "inbound", since: 6, ord: 1, host: false },
  ], undefined, T0 - 3 * 86400000),
];
const LAST_AT = { [A]: T0 + 3000, [B]: T0 + 4000, U1: T0 + 1000 };   // 每成员最近发言 (服务端 lastSaidAt)
const memberViews = ROOMS[0].members.map((m) => ({ id: m.who.id, kind: m.who.kind, name: m.name, label: m.name, via: m.via, ord: m.ord, since: m.since, host: m.host, lastAt: LAST_AT[m.who.id] }));
// 待交代: alice 问 bob 的一条 (服务端 dutyFacts: holderName / summary 为只读展示字段)
const DUTIES = [{ key: "aa000001.3@wizard:" + B, msg: "aa000001.3", seq: 3, kind: "ask", at: T0 + 3000, asker: who("wizard", A), askerName: "alice", holder: who("wizard", B), holderName: "bob", slot: "wizard:" + B, summary: "查一下配置", last: { status: "progress", seq: 4 } }];
const WORLD = {
  ok: true, at: Date.now(), base: G, self: "chat:wrG#guide",
  rooms: ROOMS,   // 用例想加 room / 节点: 给 globalThis.__extraRooms / __extraNodes (见 /api/world), 不动这份基线
  uidTargets: { [A]: "chat:wrG#guide", [B]: "chat:wrG#worker" },
  nodes: [
    { target: "chat:wrG#guide", kind: "wizard", uid: A, name: "alice", label: "alice", base: G, tag: "guide", chat: "群G", busy: false, alive: true, lastTs: T0 + 4000, rels: [] },
    { target: "chat:wrG#worker", kind: "wizard", uid: B, name: "bob", label: "bob", base: G, tag: "worker", chat: "群G", busy: false, alive: true, cacheCold: true, lastTs: T0 + 5000, rels: [] },
    { target: "human:U1", kind: "human", name: "张三", label: "👤", base: "", tag: "", chat: "", busy: false, alive: false, lastTs: T0 + 1000, rels: [] },
  ],
  plans: [], schedules: [],
  chatNames: { [G]: "群G", [OLD]: "老群" }, names: { [A]: "alice", [B]: "bob", U1: "张三", U2: "李四" }, humanNames: { "human:U1": "张三", "human:U2": "李四" },
  degraded: false,
};
// 服务端 wireMsg 给的 reQuote (见 tests/re-quote.test.ts): .4 答 .3 (第一条) + .1 + 一条查不到的。
const reQuoteOf = (m) => m.id === "aa000001.4" ? [
  { id: "aa000001.3", author: who("wizard", A), authorName: "alice", snippet: "查一下配置", at: T0 + 3000, room: G },
  { id: "aa000001.1", author: who("human", "U1"), authorName: "张三", snippet: "谁来搭把手", at: T0 + 1000, room: G },
  { id: "zz000000.404", missing: true },
] : undefined;
const ROOM = { ok: true, at: Date.now(), room: ROOMS[0], label: "群G", members: memberViews, duties: DUTIES, createdAt: T0, msgs: msgs.filter((m) => m.room === G).map((m) => (reQuoteOf(m) ? { ...m, reQuote: reQuoteOf(m) } : m)), total: 4 };
// 搜索的服务端口径在 room-view-api.test.ts 验; 这里只验前端: 面板画得出三组、点一条消息能落到那一行。
const SEARCH = (q) => ({
  ok: true, q,
  rooms: q.includes("群") ? [{ id: G, ...SEM["wecom-group"], name: "群G", group: true, preview: "bob: 查完了", lastAt: T0 + 4000, members: 3 }] : [],
  members: [],
  msgs: q.includes("配置") ? [{ id: "aa000001.3", room: G, roomName: "群G", roomKind: "wecom-group", group: true, author: who("wizard", A), authorName: "alice", toNames: ["bob"], at: T0 + 3000, snippet: "查一下配置", hits: 1 }] : [],
  msgTotal: q.includes("配置") ? 1 : 0,
});
const wizardOf = (role, card) => {
  // 人的名片 (role-view.ts: human:<userid> 解析到它自己, kind human): 没有 uid / session / 宪章。
  if (/^human:/.test(role)) {
    const nm = role === "human:U2" ? "李四" : "张三";
    return { ok: true, at: Date.now(), role: { id: role, kind: "human", name: nm, label: "👤", description: "", clones: [], spawns: [], alive: false, busy: false },
      uid: "", ledger: true, sessions: [], session: "all", plans: [], schedules: [], charter: null, ...(card ? {} : { all: false, msgs: [], total: 0, rooms: ROOMS }) };
  }
  const isBob = /worker|bob/.test(role);
  const id = isBob ? "chat:wrG#worker" : "chat:wrG#guide";
  const name = isBob ? "bob" : "alice";
  const full = { ok: true, at: Date.now(), role: { id, kind: "wizard", name, label: name, description: name + " 的职责", cwd: "/w/" + name, model: "m", bornAt: 1, chat: "群G", clones: [], spawns: [], forkedFrom: "", alive: true, busy: false, runningUntil: 0 },
    uid: isBob ? B : A, ledger: true, sessions: [{ sessionId: "s1", start: T0, end: 0, turns: 2, lastTs: T0 + 4000 }], session: "all", all: false, msgs: msgs.map((m) => ({ ...m, roomLabel: m.room === G ? "群G" : DM })), total: 5, rooms: ROOMS, plans: [], schedules: [], stats: undefined,
    charter: { tokens: 1234, at: T0 },
    ...(globalThis.__landing ? { landingRoom: globalThis.__landing } : {}) };
  if (!card) return full;
  // card=1: 只回名片 (与 shared/chat-http.ts 一致: 不带 msgs / total / rooms / stream)。
  const { msgs: _m, total: _t, rooms: _r, all: _a, ...rest } = full;
  return rest;
};

const server = createServer((req, res) => {
  const u = new URL(req.url || "/", "http://x");
  const send0 = (type, body) => { res.statusCode = 200; res.setHeader("content-type", type); res.end(body); };
  // 慢回包 (globalThis.__delay ms): 模拟远端 svr, 请求在路上的那段时间里用户还在滚。
  const send = u.pathname === "/api/room" && globalThis.__delay ? (type, body) => { globalThis.__reqs = (globalThis.__reqs || 0) + 1; setTimeout(() => send0(type, body), globalThis.__delay); } : send0;
  if (u.pathname === "/role") return send("text/html; charset=utf-8", SHELL);
  if (u.pathname === "/chat/app.js") return send("text/javascript", APP);
  if (u.pathname === "/api/world") {
    // 名册缺席 (svr 刚重启): 回包 degraded, 名字全是 id。
    if (globalThis.__degrade) return send("application/json", JSON.stringify({ ...WORLD, degraded: true, names: {}, chatNames: {}, nodes: WORLD.nodes.map((n) => ({ ...n, name: n.target })) }));
    // __channels / __world: 频道框用例 (见「频道框」一节) 补 channels 与名字表。
    return send("application/json", JSON.stringify({ ...WORLD, rooms: [...WORLD.rooms, ...(globalThis.__extraRooms || [])], nodes: [...WORLD.nodes, ...(globalThis.__extraNodes || [])],
      channels: globalThis.__channels || [],
      ...(globalThis.__world ? { uidTargets: { ...WORLD.uidTargets, ...globalThis.__world.uidTargets }, chatNames: { ...WORLD.chatNames, ...globalThis.__world.chatNames }, names: { ...WORLD.names, ...globalThis.__world.names }, humanNames: { ...WORLD.humanNames, ...globalThis.__world.humanNames } } : {}) }));
  }
  if (u.pathname === "/api/room") {
    // 滚动测试: 一百多条消息, 每次回包最后一条的正文都变 (模拟进行中的一轮 / 新消息), 逼 detail 每 4s 真重渲染一次。
    if (globalThis.__bulk) {
      const base = msgs.filter((m) => m.room === G)[0];
      const many = Array.from({ length: 120 }, (_, i) => ({ ...base, id: "bb" + String(i).padStart(6, "0") + ".1", seq: 100 + i, text: "第 " + i + " 条消息 ".repeat(8) + (i === 119 ? " v" + (globalThis.__bulk++) : "") }));
      return send("application/json", JSON.stringify({ ...ROOM, at: Date.now(), msgs: many, total: 120 }));
    }
    // 用例想让某些成员「窗口外才发过言」: globalThis.__staleMembers = [成员 id …] (lastAt 改成 3 天前)
    if (globalThis.__staleMembers) return send("application/json", JSON.stringify({ ...ROOM, members: ROOM.members.map((m) => globalThis.__staleMembers.includes(m.id) ? { ...m, lastAt: T0 - 3 * 86400000 } : m) }));
    // 用例要群公告: globalThis.__notice = 文字 (服务端把它放在 room 快照里)。
    if (globalThis.__notice) return send("application/json", JSON.stringify({ ...ROOM, room: { ...ROOM.room, notice: globalThis.__notice } }));
    return send("application/json", JSON.stringify(ROOM));
  }
  if (u.pathname === "/api/wizard" && u.searchParams.get("card") === "1" && globalThis.__cardDelay) { globalThis.__cardReqs = (globalThis.__cardReqs || 0) + 1; return setTimeout(() => send0("application/json", JSON.stringify(wizardOf(u.searchParams.get("role") || "", true))), globalThis.__cardDelay); }
  if (u.pathname === "/api/wizard") return send("application/json", JSON.stringify(wizardOf(u.searchParams.get("role") || "", u.searchParams.get("card") === "1")));
  if (u.pathname === "/api/turn") return send("application/json", JSON.stringify({ ok: true, html: '<section class="turn-group" data-key="t:t1">box</section>' }));
  if (u.pathname === "/api/tool") return send("application/json", JSON.stringify({ ok: true, html: "tool" }));
  if (u.pathname === "/api/search") return send("application/json", JSON.stringify(SEARCH(u.searchParams.get("q") || "")));
  res.statusCode = 404; res.end("no");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;

// 本机的 Chrome 就够 (不为了这一条验收去下载 playwright 配对的 Chromium)。
// 无桌面机器缺的系统库: scripts/shot-setup.sh 解在 ~/.cache/corps-shot-libs, 存在就挂进 LD_LIBRARY_PATH (与 shot.mjs 同口径)。
const shotLibsOf = (brand) => join(process.env.HOME ?? "", ".cache", `${brand}-shot-libs`, "root", "usr", "lib", "x86_64-linux-gnu");
const shotLibs = ["corps", "agentteam", "wezard"].map(shotLibsOf).find(existsSync) ?? shotLibsOf("corps");
const launchOpts = existsSync(shotLibs)
  ? { env: { ...process.env, LD_LIBRARY_PATH: [shotLibs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") }, args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] }
  : {};
const browser = await chromium.launch({ channel: "chrome", ...launchOpts }).catch(() => chromium.launch(launchOpts));
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const errs = [];
  page.on("pageerror", (e) => errs.push(String(e) + (process.env.WZ_STACK ? "\n" + e.stack : "")));
  // 只有票据 (消息尾部 ✦ 链接) 时开这一轮的主人, 不是一张随机 room。
  await page.goto(base + "/role?id=t-ticket", { waitUntil: "load" });
  // 左栏默认是列表: 「群聊」(有人参与) /「会话」(只有 wizard) 两组, 名片下有搜索入口。
  await page.waitForSelector(".rv-list .ci", { timeout: 5000 });
  const list = await page.evaluate(() => ({
    heads: [...document.querySelectorAll(".rv-list h2")].map((h) => [...h.querySelectorAll(":scope > span:not(.sp)")].map((x) => x.textContent).join("")),
    items: [...document.querySelectorAll(".rv-list .ci")].map((b) => b.getAttribute("data-room")),
    names: [...document.querySelectorAll(".rv-list .ci .t")].map((t) => t.textContent.trim()),
    sbox: !!document.querySelector("#sbox"),
    tabs: [...document.querySelectorAll("[data-side]")].map((b) => b.getAttribute("data-side") + ":" + b.textContent),
    toolsInFirstHead: !!document.querySelector(".rv-list h2:first-child [data-side]"),
    mosaic: document.querySelectorAll(".rv-list .ci .av.mosaic").length,
    chipBound: /已绑定企微/.test((document.querySelector("#rb-who") || {}).textContent || ""),
    // 时间范围: 标题行右端一个下拉, 七档 (1h/2h/6h/12h/1d/2d/全部), 默认 2d。
    win: (() => {
      const sp = document.querySelector(".rv-list h2 .sp[data-dd=win]");
      return sp ? { label: sp.querySelector(".sp-btn").textContent.trim(), items: [...sp.querySelectorAll(".sp-it")].map((b) => b.textContent.trim()) } : null;
    })(),
  }));
  assert.deepEqual(list.heads, ["群聊1", "会话1"], "列表分两组: " + JSON.stringify(list));
  assert.deepEqual(list.items, [G, DM], "群在群聊, dm 在会话");
  assert.equal(list.names[0], "群G", "显示名 = 聊天名");
  assert.equal(list.sbox, true, "名片下有搜索入口");
  assert.deepEqual(list.tabs, ["graph:图"], "列表下只有一个「图」开关 (照 main 的 .vt)");
  assert.equal(list.toolsInFirstHead, true, "开关挂在第一个分组标题右端");
  assert.equal(list.mosaic, 2, "群头像 = 成员头像拼块");
  assert.equal(list.chipBound, false, "名片上不再有「已绑定企微」chip");
  assert.deepEqual(list.win && list.win.items, ["1h", "2h", "6h", "12h", "1d", "2d", "全部"], "时间范围七档: " + JSON.stringify(list.win));
  assert.equal(list.win && list.win.label, "2d", "默认 2d");

  // 换成「全部」: 老 room 出来, 选择记进 localStorage; 再换回 2d 继续后面的验收。
  await page.click(".rv-list h2 .sp[data-dd=win] .sp-btn");
  await page.click('.rv-list .sp[data-dd=win] .sp-it[data-v="0"]');
  await page.waitForFunction(() => document.querySelectorAll(".rv-list .ci").length === 3, null, { timeout: 5000 });
  const all = await page.evaluate(() => ({
    items: [...document.querySelectorAll(".rv-list .ci")].map((b) => b.getAttribute("data-room")),
    label: document.querySelector(".rv-list .sp[data-dd=win] .sp-btn").textContent.trim(),
    saved: localStorage.getItem("corps.role.winMin"),
  }));
  assert.deepEqual(all.items, [G, OLD, DM], "「全部」= 整本账 (群聊组 G/OLD, 会话组 DM): " + JSON.stringify(all));
  assert.equal(all.label, "全部");
  assert.equal(all.saved, "0", "时间范围记在 localStorage");
  await page.click(".rv-list h2 .sp[data-dd=win] .sp-btn");
  await page.click('.rv-list .sp[data-dd=win] .sp-it[data-v="2880"]');
  await page.waitForFunction(() => document.querySelectorAll(".rv-list .ci").length === 2, null, { timeout: 5000 });
  // 切到图: 视图记在 localStorage, 之后的页面都是图。
  await page.click('[data-side="graph"]');
  await page.waitForSelector(".rv-person", { timeout: 5000 });
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "alice", null, { timeout: 5000 });
  // room 视图另开: 用 ?room= 明说。
  await page.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
  await page.waitForSelector(".rv-msg", { timeout: 5000 });
  const counts = await page.evaluate(() => ({
    rooms: document.querySelectorAll(".rv-room").length,
    directLinks: [...document.querySelectorAll('line.rv-hit[data-edge^="d|"]')].map((l) => l.getAttribute("data-link")),
    people: document.querySelectorAll(".rv-person").length,
    msgs: document.querySelectorAll(".rv-msg").length,
    title: (document.querySelector(".rv-ttl") || {}).textContent || "",
    // 成员列在整页最右 (chat detail 右边), chat detail 里不再有成员条。
    gside: !(document.querySelector("#gside") || {}).hidden,
    members: document.querySelectorAll("#gside .gs-mem").length,
    gsideRight: (() => {
      const g = document.querySelector("#gside"), m = document.querySelector(".main");
      return !!g && !!m && g.getBoundingClientRect().left >= m.getBoundingClientRect().right - 1 && g === g.parentElement.lastElementChild;
    })(),
    // host 标记在名字右边
    hostStar: (() => {
      const b = document.querySelector("#gside .gs-mem.host"), nm = b && b.querySelector(".nm"), st = b && b.querySelector(".gs-host");
      return !!nm && !!st && !nm.textContent.includes("⭐") && st.getBoundingClientRect().left >= nm.getBoundingClientRect().right - 1;
    })(),
    membar: !!document.querySelector("#membar"),
    headActs: (document.querySelector("#ch-acts") || {}).textContent || "",
  }));
  assert.equal(errs.length, 0, "页面没有脚本错误: " + errs.join(" / "));
  // 默认 2d: 3 天前的老 room 不在范围里 (ROOMS 有 3 间, 画 2 间)。
  // 两人 room (DM) 不画节点: alice—bob 之间直接一条可点的线, 点它 = 打开那个 room。
  // room 图标: 多人群聊 👥 / 人与 wizard 的单聊 💬 / 频道 #️⃣ / 帖子 📄 / 只有 wizard 的 room 👮 (图节点 + 图例); 类型文字只在 tooltip。
  const icons = await page.evaluate(() => ({
    nodes: [...document.querySelectorAll(".rv-room text")].map((t) => t.textContent.trim().split(" ")[0]),
    tip: ((document.querySelector(".rv-room title") || {}).textContent || ""),
    legend: [...document.querySelectorAll(".rv-legend .lgemo")].map((e) => e.textContent),
  }));
  assert.deepEqual(icons.nodes, ["👥"], "群 G (多人群聊) 的节点图标 = 👥: " + JSON.stringify(icons));
  assert.match(icons.tip, /群聊 · 企微群/, "类型文字留在 tooltip: " + icons.tip);
  assert.deepEqual(icons.legend.filter((e) => e !== "👤"), ["👥", "💬", "📄", "#️⃣", "👮"], "图例 room 图标 (群聊 / 单聊 / 帖子 / 存档频道 room / wizard room); 频道本身是虚线框 (.lg.frm), 不是图标: " + JSON.stringify(icons.legend));
  assert.equal(await page.evaluate(() => document.querySelectorAll(".rv-legend .lg.frm").length), 1, "图例有一个「频道」框样例");
  assert.equal(counts.rooms, 1, "room 节点数 = 2d 内有动静的 ≥3 人 room 数 (两人 room 改成连线)");
  assert.deepEqual(counts.directLinks, [DM], "两人 room 画成成员之间的线");
  assert.equal(counts.people, 3, "参与者节点数 = alice / bob / 张三");
  assert.equal(counts.msgs, 4, "room 历史 4 条");
  assert.match(counts.title, /群G/);
  assert.equal(counts.gside, true, "点开 room: 成员列出现");
  assert.equal(counts.gsideRight, true, "成员列在整页最右, chat detail 右边");
  assert.equal(counts.hostStar, true, "host 标记在名字右边");
  assert.equal(counts.members, 3, "成员列 = alice / bob / 张三");
  assert.equal(counts.membar, false, "chat detail 上不再挂成员条");
  assert.ok(counts.headActs.indexOf("刷新") < 0, "右上角不再有刷新: " + counts.headActs);

  // 选中的 room 滑出时间窗 (OLD 3 天前, 默认 2d 本不画): 图与列表同一口径, 选中的那个总在 —— 图里不能只剩 detail 开着而节点没了。
  await page.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(OLD), { waitUntil: "load" });
  await page.waitForSelector(".rv-msg, .rv-none", { timeout: 5000 });
  await page.waitForSelector('.rv-room[data-room="' + OLD + '"]', { timeout: 5000 });
  const oldG = await page.evaluate((id) => ({ node: document.querySelectorAll('.rv-room[data-room="' + id + '"]').length, rooms: document.querySelectorAll(".rv-room").length, on: !!document.querySelector('.rv-room.on[data-room="' + id + '"]') }), OLD);
  assert.deepEqual(oldG, { node: 1, rooms: 2, on: true }, "图: 选中的老 room 照画 (其余老 room 仍不画): " + JSON.stringify(oldG));
  await page.click('[data-side="list"]');
  await page.waitForSelector(".rv-list .ci", { timeout: 5000 });
  const oldL = await page.evaluate(() => [...document.querySelectorAll(".rv-list .ci")].map((b) => b.getAttribute("data-room")));
  assert.deepEqual(oldL, [G, OLD, DM], "列表: 与图同一口径, 选中的老 room 也在: " + JSON.stringify(oldL));
  await page.click('[data-side="graph"]');
  await page.waitForSelector(".rv-person", { timeout: 5000 });
  await page.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });   // 回到 G 接后面的成员栏验收
  await page.waitForSelector(".rv-msg", { timeout: 5000 });

  // 成员栏: 每成员一行 (状态着色的多边形 · 名字 · host / lead / 视角图标 · 待交代 · 最近发言); 人在前, wizard 按 host → 忙 → 最近发言; 头一行 = 成员 N · 待交代 M。
  const gs = await page.evaluate(() => {
    const items = [...document.querySelectorAll("#gside .gs-item")].map((it) => ({
      nm: it.querySelector(".nm").textContent, hostTip: (it.querySelector(".gs-host") || {}).title || "", hostTxt: (it.querySelector(".gs-host") || {}).textContent || "", hostCap: it.querySelectorAll(".gs-host svg.rv-captain").length,
      human: !!it.querySelector(".gs-mem.human"), roleTxt: (it.querySelector(".gs-role") || {}).textContent || "",
      st: ((it.querySelector(".gs-mem .smi") || {}).querySelector?.("title") || {}).textContent || "", stCls: ((it.querySelector(".gs-mem .smi") || {}).getAttribute?.("class")) || "", ago: (it.querySelector(".gs-ago") || {}).textContent || "",
      due: (it.querySelector(".gs-due") || {}).textContent || "", oneLine: it.querySelector(".gs-row").getBoundingClientRect().height < 40, grp: it.classList.contains("grp"),
    }));
    return { items, head: document.querySelector("#gside .gs-head").textContent, headTip: document.querySelector("#gside .gs-hl").title,
      noMeta: !document.querySelector("#gside .gs-meta"), openBtn: getComputedStyle(document.querySelector("#gs-open")).display, noNotice: !document.querySelector("#gs-notice") };
  });
  const by = (n) => gs.items.find((x) => x.nm === n);
  assert.deepEqual(gs.items.map((x) => x.nm), ["张三", "alice", "bob"], "排序: 人在前, wizard 里 host 在前: " + JSON.stringify(gs.items));
  assert.ok(gs.items.every((x) => x.oneLine), "每成员默认一行: " + JSON.stringify(gs.items));
  assert.deepEqual(gs.items.map((x) => x.grp), [false, true, false], "人与 wizard 之间一条分组线");
  assert.equal(by("alice").hostTxt, "", "host 用队长帽图标, 不写字"); assert.equal(by("alice").hostCap, 1, "host 的角标是队长帽 svg"); assert.match(by("alice").hostTip, /队长 \(host\)/); assert.equal(by("bob").hostCap, 0); assert.equal(by("bob").hostTip, "");
  assert.ok(by("张三").human && by("张三").st === "", "人没有状态点"); assert.ok(!gs.items.some((x) => x.roleTxt === "成员"), "不再写「成员」这种默认值");
  assert.match(by("alice").st, /空闲/, "alice 活着没在跑 = 空闲"); assert.match(by("bob").st, /空闲.*缓存已冷/, "bob 空闲且缓存冷");
  assert.match(by("alice").stCls, /st-idle/); assert.match(by("bob").stCls, /st-idle cold/, "冷是叠加在 idle 上的 class, 不再是独立的 st-stale");
  assert.match(by("bob").ago, /分钟前|刚刚/, "最近发言在行尾: " + by("bob").ago);
  assert.equal(by("bob").due, "待交代 1", "待交代数挂在处理人 bob 的同一行"); assert.equal(by("alice").due, "");
  assert.match(gs.head, /成员\s*3/); assert.match(gs.head, /待交代 1/, "栏头一行: 成员 N · 待交代 M: " + gs.head); assert.match(gs.headTip, /建于/, "建于时间进 tooltip");
  assert.ok(gs.noMeta, "没有离开成员的 duty 时不另起 meta 行"); assert.ok(gs.noNotice, "没有群公告就不显示");
  assert.equal(gs.openBtn, "none", "宽屏不显示「成员」抽屉入口");
  assert.equal(await page.evaluate(() => !!document.querySelector("#gside .gs-duties")), false, "默认不展开");
  await page.click('#gside .gs-due');
  const dt = await page.evaluate(() => (document.querySelector("#gside .gs-duties .gs-dt") || {}).textContent || "");
  assert.match(dt, /#3/); assert.match(dt, /alice/); assert.match(dt, /问/); assert.match(dt, /查一下配置/, "展开 = #seq · 提问者 · kind · 摘要: " + dt);
  await page.click('#gside .gs-due');
  assert.equal(await page.evaluate(() => !!document.querySelector("#gside .gs-duties")), false, "再点收起");

  // 群公告: 成员栏顶部 📌 一段字, 默认最多两行 (超出省略), 点开展开全文, 再点收起; 空的不显示 (上面已断言)。
  globalThis.__notice = "本周重点: 把成员栏重做成一行一人。".repeat(8);
  await page.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
  await page.waitForSelector("#gside .gs-notice", { timeout: 5000 });
  const nh = () => page.evaluate(() => { const e = document.querySelector("#gs-notice"), t = e.querySelector(".gs-nt"); return { h: e.getBoundingClientRect().height, lh: parseFloat(getComputedStyle(t).lineHeight), top: e === document.querySelector("#gside").firstElementChild, txt: e.textContent, on: e.getAttribute("aria-expanded") }; });
  const n0 = await nh();
  assert.ok(n0.top && n0.txt.startsWith("📌"), "公告在成员栏最上面, 以 📌 开头: " + JSON.stringify(n0));
  assert.ok(n0.h < n0.lh * 2 + 20, "默认最多两行: " + JSON.stringify(n0));
  await page.click("#gs-notice");
  const n1 = await nh();
  assert.ok(n1.h > n0.h + n0.lh && n1.on === "true", "点开展开全文: " + JSON.stringify([n0.h, n1.h]));
  await page.click("#gs-notice");
  assert.ok((await nh()).h <= n0.h + 1, "再点收起");
  delete globalThis.__notice;
  await page.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
  await page.waitForSelector("#gside .gs-item", { timeout: 5000 });

  // quote: 答的那条画成引用块 (发话人 + 摘要), 头部不再有「答」和裸 id; 多个 re 只画第一条, 其余收成 +N; 点击落到原消息并高亮。
  const qt = await page.evaluate(() => {
    const art = document.querySelector('.rv-msg[data-id="aa000001.4"]');
    return { q: art.querySelector(".rv-bub .rv-quote .rq-it .rq-tx")?.textContent, who: art.querySelector(".rq-who")?.textContent, items: art.querySelectorAll(".rv-quote .rq-it").length, more: art.querySelector(".rq-more")?.textContent, head: art.querySelector(".rv-mh").textContent, restHidden: art.querySelector(".rq-rest").hidden };
  });
  assert.equal(qt.q, "查一下配置"); assert.equal(qt.who, "alice");
  assert.equal(qt.more, "+2", "多 re 折成 +N: " + JSON.stringify(qt));
  assert.ok(!/答/.test(qt.head) && !/↩/.test(qt.head), "头部没有「答」与裸 id: " + qt.head);
  await page.click('.rv-msg[data-id="aa000001.4"] .rq-more');
  assert.equal(await page.evaluate(() => document.querySelector('.rv-msg[data-id="aa000001.4"] .rq-rest').hidden), false, "点 +N 展开其余");
  assert.equal(await page.evaluate(() => document.querySelectorAll('.rv-msg[data-id="aa000001.4"] .rq-rest .rq-gone').length), 1, "查不到的降级成「较早的消息」");
  await page.click('.rv-msg[data-id="aa000001.4"] .rv-quote .rq-it');
  await page.waitForFunction(() => document.querySelector('.rv-msg[data-id="aa000001.3"]').classList.contains("hit"), null, { timeout: 3000 });

  // 点一条消息的「过程」→ 服务端渲染的过程框进来
  await page.click(".rv-open");
  await page.waitForSelector(".rv-box .turn-group", { timeout: 5000 });
  const po = await page.evaluate(() => { const b = document.querySelector(".rv-open"), art = b.closest(".rv-msg"); const kids = [...art.children]; return { on: b.classList.contains("on"), exp: b.getAttribute("aria-expanded"), boxIdx: kids.findIndex((e) => e.classList.contains("rv-box")), headIdx: kids.findIndex((e) => e.classList.contains("rv-mh")), bubIdx: kids.findIndex((e) => e.classList.contains("rv-bub")) }; });
  assert.ok(po.on && po.exp === "true", "展开后「过程」按钮高亮 + aria-expanded: " + JSON.stringify(po));
  assert.ok(po.boxIdx < po.headIdx && po.headIdx < po.bubIdx, "过程框 → 头 → 气泡: " + JSON.stringify(po));
  await page.click(".rv-open");
  assert.equal(await page.evaluate(() => document.querySelector(".rv-open").classList.contains("on")), false, "收起后恢复常态");
  await page.click(".rv-open");
  await page.waitForSelector(".rv-box .turn-group", { timeout: 5000 });

  // 点 wizard 节点 (bob 是 G 的成员): 视角换成 bob, room 选中保留; 再点 ✕ 取消选中 → 看 bob 的全部聊天记录 (只看与我相关)。
  await page.click('.rv-person[data-node="chat:wrG#worker"]');
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "bob", null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => (document.querySelector(".rv-ttl") || {}).textContent), "群G", "成员间换视角: 右栏仍是这个 room");
  await page.click('.rv-room[data-room="' + G + '"]');   // 再点选中的 room 节点 = 取消选中
  await page.waitForFunction(() => (document.querySelector(".rv-ttl") || {}).textContent === "bob 的全部聊天记录", null, { timeout: 5000 });
  // 左栏顶上必须是「这个人」: 名字 / 状态 / 职责 / 宪章入口 —— room 图不是名片的替代品。
  const card = await page.evaluate(() => ({
    name: ((document.querySelector("#rb-who .nm") || {}).textContent || "").trim(),
    job: ((document.querySelector("#rb-who .job") || {}).textContent || "").trim(),
    charter: ((document.querySelector('#rb-who [data-rb="charter"]') || {}).textContent || "").trim(),
    title: document.title,
  }));
  assert.equal(card.name, "bob", "左栏顶上是选中的 wizard: " + JSON.stringify(card));
  assert.match(card.job, /bob 的职责/);
  assert.match(card.charter, /1\.2k/, "宪章入口带体量: " + card.charter);
  assert.match(card.title, /bob 的视角/);
  const side = await page.evaluate(() => ({
    gside: !(document.querySelector("#gside") || {}).hidden,
    // session 下拉在 aa5843a 从 #rv-session 挪进名片的 #rb-sp (旧断言一直红着, 这次一并改过来)。
    sess: !!document.querySelector("#rb-who #rb-sp"),
    charterBtn: !!document.querySelector("#ch-acts #rv-charter"),
    btns: document.querySelectorAll("#ch-acts button:not(.gs-open)").length,
    ttl: (document.querySelector(".rv-ttl") || {}).textContent,
  }));
  assert.equal(side.ttl, "bob 的全部聊天记录", "未选中 room: 标题 =「<role 名> 的全部聊天记录」(不写视角)");
  assert.equal(side.btns, 0, "右栏头没有「只看与我相关 / 全部消息」「取消选中」按钮");
  assert.equal(side.gside, false, "看 wizard 时成员列收起");
  assert.equal(side.sess, true, "全部会话 (session 切换) 在左上名片里");
  assert.equal(side.charterBtn, false, "宪章不再占右栏头");

  // 从群 link 深链打开: role= 带着目标 —— 打开的就是它, 不是第一个 room。
  await page.goto(base + "/role?id=t-ticket&role=" + encodeURIComponent("chat:wrG#guide"), { waitUntil: "load" });
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "alice", null, { timeout: 5000 });
  await page.waitForSelector(".rv-msg", { timeout: 5000 }); // 名片先于消息渲染 (消息走 /api/wizard 异步), 不等就读到 0 行
  const deep = await page.evaluate(() => ({ name: ((document.querySelector("#rb-who .nm") || {}).textContent || "").trim(), rows: document.querySelectorAll(".rv-msg").length }));
  assert.equal(deep.name, "alice", "深链选中的就是 role=");
  assert.ok(deep.rows > 0, "深链打开有消息");

  // 切回列表, 再用搜索: 输入 → 三组结果 → 点消息 → 打开那个 room 并落到那一行。
  await page.click('[data-side="list"]');
  await page.waitForSelector(".rv-list .ci", { timeout: 5000 });
  await page.click("#sbox");
  await page.waitForSelector(".sk:not([hidden]) .sk-it", { timeout: 5000 });
  const recentN = await page.evaluate(() => document.querySelectorAll(".sk-it.conv").length);
  assert.equal(recentN, 3, "空查询列最近的 room (搜索不按时间窗裁: fixture 三间都在)");
  await page.fill("#sk-q", "配置");
  await page.waitForSelector(".sk-it.msg", { timeout: 5000 });
  const hit = await page.evaluate(() => ({ sn: document.querySelector(".sk-it.msg .sn").innerHTML, where: document.querySelector(".sk-it.msg .where").textContent }));
  assert.match(hit.sn, /<mark>配置<\/mark>/, "命中词高亮");
  assert.match(hit.where, /群聊 · 群G/);
  await page.click(".sk-it.msg");
  await page.waitForSelector('.rv-msg.hit[data-id="aa000001.3"]', { timeout: 5000 });
  assert.equal(await page.evaluate(() => document.querySelector(".sk").hidden), true, "选中后面板收起");

  // ══ 视角模型: role = 视角 (永远只有一个人), room = 可选的选中态; 点 room 只换选中, 点人才换 role ══
  const TA = "chat:wrG#guide", TB = "chat:wrG#worker", enc = encodeURIComponent;
  const q = () => new URL(page.url()).searchParams;
  const cardName = () => page.evaluate(() => ((document.querySelector("#rb-who .nm") || {}).textContent || "").trim());
  const meAuthors = () => page.evaluate(() => [...document.querySelectorAll("#thread-in .rv-msg.me")].map((m) => m.getAttribute("data-id")));
  const ciOn = () => page.evaluate(() => [...document.querySelectorAll(".rv-list .ci.on")].map((e) => e.getAttribute("data-room")));
  // 头 = 选中 room 时是 room 名, 未选中时是「<role 名> 的全部聊天记录」; 再没有「✕ 取消选中」/「只看与我相关」按钮。
  const ttlIs = (t) => page.waitForFunction((x) => (document.querySelector(".rv-ttl") || {}).textContent === x, t, { timeout: 5000 });
  const viewTab = (v) => page.evaluate((x) => !!document.querySelector('[data-side="' + x + '"]'), v);
  const goListView = async () => { if (await viewTab("list")) await page.click('[data-side="list"]'); await page.waitForSelector(".rv-list .ci", { timeout: 5000 }); };
  const goGraphView = async () => { if (await viewTab("graph")) await page.click('[data-side="graph"]'); await page.waitForSelector(".rv-person", { timeout: 5000 }); };

  // a. ?role=A&room=G: 名片是 A (wizard, 不是 room); 列表高亮 G; detail 是 G, A 说的行靠右 (.me); 头上有取消按钮, 标题行写「A 的视角」。
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg", { timeout: 5000 });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });
  assert.equal(await cardName(), "alice", "选中 room 时名片仍是 role (wizard 名), 不是 room");
  assert.deepEqual(await ciOn(), [G], "列表高亮选中的 room");
  assert.deepEqual(await meAuthors(), ["aa000001.2", "aa000001.3"], "A 说的两行靠右 (.me)");
  const a1 = await page.evaluate(() => ({ ttl: document.querySelector(".rv-ttl").textContent, sub: !!document.querySelector(".rv-sub"), pov: ((document.querySelector("#ch-who .rv-pov-tag") || {}).textContent || "").trim(),
    clr: (() => { const x = document.querySelector("#ch-who #rv-clr"); if (!x) return null; const r = x.getBoundingClientRect(); return { title: x.title, w: r.width, h: r.height }; })(), btns: document.querySelectorAll("#ch-acts button:not(.gs-open)").length,
    sess: !!document.querySelector("#rb-who #rb-sp .sp"), me: (document.querySelector("#gside .gs-mem.me .nm") || {}).textContent }));
  assert.equal(a1.ttl, "群G", "标题 = room 名");
  // 人在群里直接说的话 (无 to / re): 头上的收件人用账本行的 wakeTo (alice), 不再只剩 `张三 —群G→`。
  const hh = await page.evaluate(() => { const p = document.querySelector('#thread-in .rv-msg[data-id="aa000001.1"] .rv-path'); return { txt: p ? p.textContent : "", to: p ? [...p.querySelectorAll(".rv-tag")].map((e) => e.textContent) : [] }; });
  assert.deepEqual(hh.to, ["alice"], "人话头部有收件人 (wakeTo): " + JSON.stringify(hh));
  assert.equal(a1.sub, false, "头不再写「👁 X 的视角」sub 行");
  assert.equal(a1.btns, 0, "#ch-acts 里没有取消选中按钮 (× 在标题行里, 不在右侧按钮区)");
  assert.equal(a1.pov, "👁 alice", "两者都选: 标题行挂「👁 role 名」(视角的体现), 不在 .rv-ttl 内");
  const ord = await page.evaluate(() => [...document.querySelectorAll("#ch-who .rv-trow > *")].map((e) => e.classList.contains("rv-ttl") ? "ttl" : e.id === "rv-clr" ? "clr" : e.classList.contains("rv-pov-tag") ? "pov" : "?"));
  assert.deepEqual(ord, ["ttl", "clr", "pov"], "标题行顺序: room 名 × 👁 role 名 (× 在两者之间): " + JSON.stringify(ord));
  assert.ok(a1.clr && a1.clr.title === "取消选择 room" && a1.clr.w >= 32 && a1.clr.h >= 32, "标题行有 × (hover 提示「取消选择 room」, 触控区 ≥32px): " + JSON.stringify(a1.clr));
  assert.equal(a1.me, "alice", "成员列里当前视角那行带 .me");
  assert.equal(q().get("role"), TA); assert.equal(q().get("room"), G);
  // a'. 点 ×: 只清 room、保留 role —— 标题回「A 的全部聊天记录」, 标题行不再有 × / 视角标, 列表无高亮, URL room= 空 role 不变。再回到 ?role=A&room=G 接后面的用例。
  await page.click("#ch-who #rv-clr");
  await ttlIs("alice 的全部聊天记录");
  const a2 = await page.evaluate(() => ({ clr: !!document.querySelector("#rv-clr"), pov: !!document.querySelector(".rv-pov-tag"), on: document.querySelectorAll(".rv-list .ci.on").length, card: ((document.querySelector("#rb-who .nm") || {}).textContent || "").trim() }));
  assert.deepEqual(a2, { clr: false, pov: false, on: 0, card: "alice" }, "只选 role: 无 ×, 名片仍是 alice, 无 room 高亮: " + JSON.stringify(a2));
  assert.equal(q().get("room"), ""); assert.equal(q().get("role"), TA);
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });

  // b. 图: A 节点带 .on (视角); 选中 edge (m|G|p:A) 带 sel, 点它 = 取消选中 (URL room= 空, 无 .on / sel), detail 换成 A 的全部记录; 再点 G 节点 = 重新选中。
  await goGraphView();
  const g1 = await page.evaluate((ta) => ({
    pov: [...document.querySelectorAll(".rv-person")].filter((e) => e.classList.contains("on")).map((e) => e.getAttribute("data-node")),
    sel: document.querySelectorAll("line.rv-edge.sel").length,
    onEdges: document.querySelectorAll("line.rv-edge.on").length,
    roomOn: !!document.querySelector('.rv-room.on[data-room="' + "chat:wrG" + '"]'),
    selGeo: (() => { const l = document.querySelector("line.rv-edge.sel"), h = document.querySelector('line.rv-hit[data-edge="m|chat:wrG|p:' + ta + '"]');
      return !!l && !!h && ["x1", "y1", "x2", "y2"].every((k) => l.getAttribute(k) === h.getAttribute(k)); })(),
  }), TA);
  assert.deepEqual(g1.pov, [TA], "只有当前 role 的节点带 .on: " + JSON.stringify(g1));
  assert.equal(g1.sel, 1, "role → 选中 room 的成员边有 sel (只一条)");
  assert.equal(g1.onEdges, 1, "其余成员边不再高亮: .on 也只有 role→room 那一条 (同一条 sel), 别的保持普通灰");
  assert.equal(g1.selGeo, true, "sel 的就是 m|G|p:A 那条 (与它的点击线同一线段)");
  assert.equal(g1.roomOn, true, "room 节点 .on");
  await page.dispatchEvent('line.rv-hit[data-edge="m|' + G + '|p:' + TA + '"]', "click");
  await ttlIs("alice 的全部聊天记录");
  const g2a = await page.evaluate(() => ({ sel: document.querySelectorAll("line.rv-edge.sel").length, on: document.querySelectorAll(".rv-room.on, line.rv-edge.on").length, ttl: document.querySelector(".rv-ttl").textContent,
    pov: document.querySelectorAll(".rv-person.on").length }));
  assert.equal(q().get("room"), "", "取消选中: URL 写 room= 空串 (刷新不会被落点重新选中)"); assert.equal(q().get("role"), TA);
  assert.equal(q().has("room"), true);
  assert.equal(g2a.sel + g2a.on, 0, "取消选中后图上没有 on / sel: " + JSON.stringify(g2a));
  assert.equal(g2a.ttl, "alice 的全部聊天记录", "detail 换成 A 的全部记录");
  assert.equal(g2a.pov, 1, "视角标记仍在 (role 没变)");
  assert.equal(await cardName(), "alice", "取消选中不换名片");
  await page.click('.rv-room[data-room="' + G + '"]');
  await ttlIs("群G");
  await page.waitForFunction(() => document.querySelectorAll("line.rv-edge.sel").length === 1, null, { timeout: 5000 });
  assert.equal(q().get("room"), G, "点 room 节点重新选中");
  // 再点一次选中的 room 节点 = 取消选中 (toggle)
  await page.click('.rv-room[data-room="' + G + '"]');
  await ttlIs("alice 的全部聊天记录");
  await page.click('.rv-room[data-room="' + G + '"]');
  await ttlIs("群G");

  // c. 选中 G 时点 G 的成员 B → room 保留、名片换 B、「我」换人; 点非成员 → room 清空。
  await goListView();
  await page.click('#gside .gs-mem[data-node="' + TB + '"]');
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "bob", null, { timeout: 5000 });
  assert.equal(q().get("room"), G, "成员间换视角: room 保留"); assert.equal(q().get("role"), TB);
  await page.waitForFunction(() => [...document.querySelectorAll("#thread-in .rv-msg.me")].map((m) => m.getAttribute("data-id")).join() === "aa000001.4", null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => (document.querySelector("#gside .gs-mem.me .nm") || {}).textContent), "bob", "成员列的视角标记跟着换");
  assert.deepEqual(await ciOn(), [G]);
  // 非成员: detail 里点一个不在 G 里的名字 (消息里的 data-node 同一条路径) → 选中清空, 看它的全部记录。
  await page.evaluate(([id, name]) => {
    const el = document.createElement("span"); el.className = "rv-au"; el.setAttribute("data-node", id); el.id = "probe-nonmember"; el.textContent = name;
    document.querySelector("#thread-in").appendChild(el);
  }, ["chat:wrNobody#x", "路人"]);
  await page.click("#probe-nonmember");
  await ttlIs("alice 的全部聊天记录");
  assert.equal(q().get("room"), "", "点非成员: room 选中清空"); assert.equal((await ciOn()).length, 0, "列表无高亮");
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });

  // c2. 换 role 后新名片在路上 (card=1 慢 2.5s): 名片不能还是旧人 —— 占位用新 role 的名字, 回包后才是完整名片。
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });
  globalThis.__cardDelay = 2500;
  await page.click('#gside .gs-mem[data-node="' + TB + '"]');
  await page.waitForTimeout(600);
  const slow = await page.evaluate(() => ({ name: ((document.querySelector("#rb-who .nm") || {}).textContent || "").trim(), job: !!document.querySelector("#rb-who .job"), sub: (document.querySelector(".rv-sub") || {}).textContent || "" }));
  assert.equal(slow.name, "bob", "新名片在路上时不画旧人 (alice), 先用新 role 的名字占位: " + JSON.stringify(slow));
  assert.equal(slow.job, false, "占位名片没有旧人的职责");
  assert.equal(slow.sub.trim(), "", "头不写视角 sub 行");
  await page.waitForFunction(() => document.querySelector("#rb-who .job"), null, { timeout: 6000 });
  assert.equal(await cardName(), "bob", "名片回包后是完整的新人");
  globalThis.__cardDelay = 0;
  // 选中 room 时 world 每 6s 一拍, 名片只在过了 30s 才跟着刷 (card=1 服务端不便宜): 8s 内不会再发 card 请求。
  globalThis.__cardDelay = 1; globalThis.__cardReqs = 0;
  await page.waitForTimeout(8000);
  assert.equal(globalThis.__cardReqs, 0, "名片不随每拍 world 刷: " + globalThis.__cardReqs);
  globalThis.__cardDelay = 0;

  // d. 旧链接: ?room=G (无 role) → 名片是 wizard (落点 alice 是成员), 选中 G; ?role=<dm id> → 选中该 dm, 名片是 wizard。
  await page.goto(base + "/role?id=t-ticket&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg", { timeout: 5000 });
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "alice", null, { timeout: 5000 });
  assert.deepEqual(await ciOn(), [G], "旧链接 ?room=G: 选中 G");
  assert.equal(q().get("role"), TA, "role 补进 URL");
  await page.goto(base + "/role?id=t-ticket&role=" + enc(DM), { waitUntil: "load" });
  await page.waitForFunction((id) => document.querySelector('.rv-list .ci.on[data-room="' + id + '"]'), DM, { timeout: 5000 });
  assert.equal(await cardName(), "alice", "?role=<dm id>: 名片是 wizard 不是 room");
  assert.equal(q().get("room"), DM); assert.equal(q().get("role"), TA, "dm 的成员里落点 alice 在 → 用它");
  // 落点 role 不是该 room 的成员 → 用 host: OLD 里只有一个人 (李四, human) 没有 wizard —— 退到第一个 human 成员。
  await page.goto(base + "/role?id=t-ticket&room=" + enc(OLD), { waitUntil: "load" });
  await page.waitForFunction(() => /^human:/.test(new URL(location.href).searchParams.get("role") || ""), null, { timeout: 5000 });
  assert.equal(q().get("role"), "human:U2", "没有 wizard 成员时用第一个 human 成员: " + page.url());
  assert.equal(q().get("room"), OLD);

  // e. 无 room 参数 + 票据 landingRoom=G 且 role 是成员 → 选中 G (detail link); room= 空 → 不选; 落点 room 不存在 / role 非成员 → 不选。
  globalThis.__landing = G;
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA), { waitUntil: "load" });
  await page.waitForFunction((id) => document.querySelector('.rv-list .ci.on[data-room="' + id + '"]'), G, { timeout: 5000 });
  assert.equal(await cardName(), "alice"); assert.equal(q().get("room"), G, "落点只在 boot 用一次, 之后 URL 带 room");
  await page.goto(base + "/role?id=t-ticket", { waitUntil: "load" });
  await page.waitForFunction((id) => document.querySelector('.rv-list .ci.on[data-room="' + id + '"]'), G, { timeout: 5000 });
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=", { waitUntil: "load" });
  await ttlIs("alice 的全部聊天记录");
  assert.deepEqual(await ciOn(), [], "room= 空: 明确不选, 不被落点重新选中");
  assert.equal(q().get("room"), "");
  globalThis.__landing = "chat:wrGone";   // 不存在的 room: 不选
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA), { waitUntil: "load" });
  await ttlIs("alice 的全部聊天记录");
  assert.deepEqual(await ciOn(), [], "落点 room 不存在: 不选");
  globalThis.__landing = "";

  // f. popstate: detail 里点进别人 → history.back() 恢复原 role + room。
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await page.waitForSelector("#thread-in .rv-msg.me", { timeout: 5000 });
  await page.click('#thread-in .rv-msg[data-id="aa000001.4"] .rv-au');   // bob 的名字 (在 detail 里点, 压返回栈)
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "bob", null, { timeout: 5000 });
  assert.equal(q().get("role"), TB); assert.equal(q().get("room"), G);
  await page.goBack();
  await page.waitForFunction(() => (document.querySelector("#rb-who .nm") || {}).textContent?.trim() === "alice", null, { timeout: 5000 });
  assert.equal(q().get("role"), TA, "返回: 视角回到 alice"); assert.equal(q().get("room"), G, "返回: room 选中仍是 G");
  assert.deepEqual(await meAuthors(), ["aa000001.2", "aa000001.3"]);
  await goListView();

  // 补两间 room 再看图:
  //  · HM = alice + 人 (张三): 有 human 成员, 仍画 room 节点, 不收成直连线;
  //  · DM2 = alice + C: C 不在 world.nodes 里 (活跃过滤会筛掉的那种), 成员也得补进图, 两 wizard 的 dm 画成直连线。
  const C = "w" + "3".padStart(12, "0");
  const HM = "user:U1", DM2 = "dm:" + [A, C].sort().join("|");
  ROOMS.push(
    { ...roomFact(HM, "wecom-dm", [
      { who: who("wizard", A), name: "alice", via: "founder", since: 7, ord: 1, host: true },
      { who: who("human", "U1"), name: "张三", via: "inbound", since: 8, ord: 2, host: false },
    ], who("wizard", A), T0 + 6000), unread: 1 },
    // carol 只在这间三人 room 里 (多人 room 的成员随 room 一起展示): 否则她只靠 DM2 一间两人 dm 连着, 不会出现在图上 (见下面「LeoLane 形态」)。
    roomFact("adhoc:three", "adhoc", [
      { who: who("wizard", A), name: "alice", via: "founder", since: 11, ord: 1, host: true },
      { who: who("wizard", B), name: "bob", via: "invite", since: 12, ord: 2, host: false },
      { who: who("wizard", C), name: "carol", via: "invite", since: 13, ord: 3, host: false },
    ], who("wizard", A), T0 + 6500),
    roomFact(DM2, "dm", [
      { who: who("wizard", A), name: "alice", via: "founder", since: 9, ord: 1, host: true },
      { who: who("wizard", C), name: "carol", via: "invite", since: 10, ord: 3, host: false },
    ], who("wizard", A), T0 + 7000),
  );
  WORLD.names[C] = "carol";
  await page.goto(base + "/role?id=t-ticket", { waitUntil: "load" });
  await page.click('[data-side="graph"]');
  await page.waitForSelector(".rv-person", { timeout: 5000 });
  const g2 = await page.evaluate(() => ({
    roomNodes: [...document.querySelectorAll(".rv-room")].map((e) => e.getAttribute("data-room")),
    links: [...document.querySelectorAll('line.rv-hit[data-edge^="d|"]')].map((l) => l.getAttribute("data-link")),
    // 取名字那行文本: 节点的 textContent 还带着悬浮提示 (<title>), 整串比对会对不上名字。
    people: [...document.querySelectorAll(".rv-person")].map((e) => ([...e.querySelectorAll("text")].pop() || e).textContent.trim()),
  }));
  assert.ok(g2.roomNodes.includes(HM), "有 human 成员的两人 room 仍画 room 节点: " + JSON.stringify(g2));
  assert.ok(!g2.links.includes(HM), "有 human 成员的 room 不画直连线");
  assert.equal(await page.evaluate((id) => (document.querySelector('.rv-room[data-room="' + id + '"] .rv-un text') || {}).textContent, HM), "1", "room 右上角是未读数量");
  await page.click('.rv-room[data-room="' + HM + '"]');
  await page.waitForFunction((id) => !document.querySelector('.rv-room[data-room="' + id + '"] .rv-un'), HM, { timeout: 5000 });
  assert.ok(g2.people.includes("carol"), "成员不在 world.nodes / 活跃过滤里也补进图: " + JSON.stringify(g2));
  assert.ok(g2.links.includes(DM2), "两 wizard 的 dm 画成直连线: " + JSON.stringify(g2));
  assert.ok(!g2.roomNodes.includes(DM2), "两 wizard 的 dm 没有 room 节点");

  // 节点样式: 人 = 👤 + 名字 / wizard = 圆点; 状态 idle (alice, 缓存热) / idle + cold = 空闲且缓存冷 (bob, cacheCold) / asleep = 休眠 (carol, 注册表里没有, 无动静记录 = 冷); host → room 是特殊边。
  const look = await page.evaluate(() => ({
    human: (document.querySelector('.rv-person.human text.rv-emo') || {}).textContent,
    humanName: (document.querySelector('.rv-person.human text.rv-nm') || {}).textContent,
    humanShape: !!document.querySelector('.rv-person.human .sh'),
    alice: document.querySelector('.rv-person[data-node="chat:wrG#guide"]').getAttribute("class"),
    bob: document.querySelector('.rv-person[data-node="chat:wrG#worker"]').getAttribute("class"),
    carol: [...document.querySelectorAll(".rv-person")].find((e) => e.textContent.includes("carol")).getAttribute("class"),
    hostEdges: document.querySelectorAll(".rv-edge.host").length,
    plainEdges: document.querySelectorAll(".rv-edge:not(.host):not(.direct)").length,
  }));
  assert.equal(look.human, "👤", "用户画成 👤 emoji");
  assert.equal(look.humanName, "张三", "emoji 下写着用户名字 (多位用户靠名字分辨)");
  assert.equal(look.humanShape, false, "用户不再是方块 / 圆");
  assert.match(look.alice, /st-idle/, "alice: pane 在、缓存热 = idle");
  assert.match(look.alice, /^(?!.*\bcold\b)/, "alice: 缓存热不带 cold");
  assert.match(look.bob, /st-idle/, "bob: pane 在 = idle");
  assert.match(look.bob, /\bcold\b/, "bob: 缓存已冷 = 叠加 cold (不再是独立的 st-stale)");
  assert.match(look.carol, /st-asleep/, "carol: pane 不在 = asleep");
  assert.ok(look.hostEdges >= 1, "host → room 是特殊边 (.rv-edge.host)");
  assert.ok(look.plainEdges >= 1, "普通成员边仍在");
  // 增量更新: 数据变了 (bob 开始干活) 只改样式, 节点元素与坐标原样保留, 不整图重画。
  const before = await page.evaluate(() => {
    const e = document.querySelector('.rv-person[data-node="chat:wrG#worker"]');
    window.__bobEl = e;
    return e.getAttribute("transform");
  });
  WORLD.nodes[1].busy = true;
  await page.waitForFunction(() => /st-working/.test(document.querySelector('.rv-person[data-node="chat:wrG#worker"]').getAttribute("class")), null, { timeout: 20000 });
  const kept = await page.evaluate(() => window.__bobEl.isConnected && window.__bobEl === document.querySelector('.rv-person[data-node="chat:wrG#worker"]'));
  assert.equal(kept, true, "数据刷新是增量: 同一个节点元素, 没有整图重建");
  assert.ok(before, "节点带坐标");

  // 视窗缩放: graph 区域跟着调尺寸, 节点元素 / 坐标原样保留 (不整图重排)。
  await page.goto(base + "/role?id=t-ticket", { waitUntil: "load" });
  // 左栏视图记在 localStorage: 上一段已经停在图上时按钮是「换成列表」, 不能再点。
  if (!(await page.$(".rv-graph"))) await page.click('[data-side="graph"]');
  await page.waitForSelector(".rv-person", { timeout: 5000 });
  const sz0 = await page.evaluate(() => {
    const sv = document.querySelector(".rv-graph");
    window.__nodeEl = document.querySelector(".rv-person");
    return { w: +sv.getAttribute("width"), h: +sv.getAttribute("height"), tf: window.__nodeEl.getAttribute("transform") };
  });
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.waitForFunction((w) => +document.querySelector(".rv-graph").getAttribute("width") > w + 20, sz0.w, { timeout: 5000 });
  const sz1 = await page.evaluate(() => ({ same: window.__nodeEl === document.querySelector(".rv-person"), h: +document.querySelector(".rv-graph").getAttribute("height") }));
  assert.equal(sz1.same, true, "缩放不重建节点");
  assert.ok(sz1.h > sz0.h, "高度也跟着变大: " + JSON.stringify({ sz0, sz1 }));

  // 名册缺席 (svr 刚重启) 的首屏: 图里不露 id, 名册一到 (2s 重取) 立刻换成真名。
  globalThis.__degrade = true;
  await page.goto(base + "/role?id=t-ticket", { waitUntil: "load" });
  if (!(await page.$(".rv-graph"))) await page.click('[data-side="graph"]');
  await page.waitForSelector(".rv-person", { timeout: 5000 });
  const idLeak = await page.evaluate(() => [...document.querySelectorAll(".rv-graph text")].map((t) => t.textContent).filter((t) => /(?:chat|uid|dm):|w0{6}/.test(t)));
  assert.deepEqual(idLeak, [], "名册缺席时图里不露 id: " + JSON.stringify(idLeak));
  globalThis.__degrade = false;
  await page.waitForFunction(() => [...document.querySelectorAll(".rv-person text.rv-nm")].some((t) => t.textContent === "alice"), null, { timeout: 8000 });

  // detail 的定时刷新不能把滚动位置拽走: 滚到中间, 每 4s 回包都有变化, 等 >10s scrollTop 纹丝不动 (含「用户正滚动时延后」)。
  globalThis.__bulk = 1;
  await page.click('.rv-room[data-room="' + G + '"]');
  await page.waitForFunction(() => document.querySelectorAll("#thread-in .rv-msg").length >= 100, null, { timeout: 8000 });
  const mid = await page.evaluate(() => { const t = document.querySelector("#thread"); t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 2); return t.scrollTop; });
  // 「scroll to bottom」: 滚到中间 (离底 > 80px) 就浮出来, 点它平滑滚到底后收起; 它在 .thread 外一层, 不进滚动内容。
  await page.waitForFunction(() => !document.querySelector("#to-bottom").hidden, null, { timeout: 3000 });
  assert.equal(await page.evaluate(() => document.querySelector("#to-bottom").parentElement.id), "" , "按钮不在 #thread 内");
  assert.equal(await page.evaluate(() => !!document.querySelector("#thread #to-bottom")), false);
  await page.click("#to-bottom");
  await page.waitForFunction(() => { const t = document.querySelector("#thread"); return t.scrollHeight - t.scrollTop - t.clientHeight <= 80 && document.querySelector("#to-bottom").hidden; }, null, { timeout: 5000 });
  await page.evaluate(() => { const t = document.querySelector("#thread"); t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 2); });
  await page.waitForTimeout(10500);
  const mid2 = await page.evaluate(() => ({ top: document.querySelector("#thread").scrollTop, n: window.__ticks }));
  assert.ok(Math.abs(mid2.top - mid) <= 2, "定时刷新后滚动位置不变: " + mid + " → " + mid2.top);
  // 请求在路上时用户又滚了一段: 回包渲染后停在用户滚到的位置, 不被拽回发请求前的位置。
  globalThis.__delay = 1500; globalThis.__reqs = 0;
  await page.waitForFunction(() => true);
  const r0 = globalThis.__reqs;
  await page.waitForFunction(() => document.querySelector("#thread").scrollTop >= 0);
  while (globalThis.__reqs === r0) await new Promise((r) => setTimeout(r, 50));   // 一发刷新请求已出发、回包还要 1.5s
  const moved = await page.evaluate(() => { const t = document.querySelector("#thread"); t.scrollTop = t.scrollTop + 400; return t.scrollTop; });
  await page.waitForTimeout(2600);
  const after = await page.evaluate(() => document.querySelector("#thread").scrollTop);
  assert.ok(Math.abs(after - moved) <= 2, "在途请求回来后不把滚动拽回旧位置: " + moved + " → " + after);
  globalThis.__delay = 0;
  globalThis.__bulk = 0;

  // 侧栏拖拽调宽: 图视角记 wz.sbw.graph (与列表的 wz.sbw.list 互不相干), 图随之重算; 双击恢复默认。
  const sw0 = await page.evaluate(() => ({ side: document.querySelector(".side").getBoundingClientRect().width, svg: +document.querySelector(".rv-graph").getAttribute("width") }));
  assert.ok(Math.abs(sw0.side - 560) < 3, "图视角默认 40% 宽 (1400 * 0.4): " + sw0.side);
  const hb = await (await page.$(".sb-rs")).boundingBox();
  await page.mouse.move(hb.x + hb.width / 2, hb.y + 200);
  await page.mouse.down();
  await page.mouse.move(hb.x + hb.width / 2 + 120, hb.y + 200, { steps: 4 });
  await page.mouse.up();
  const sw1 = await page.evaluate(() => ({ side: document.querySelector(".side").getBoundingClientRect().width, key: localStorage.getItem("wz.sbw.graph"), list: localStorage.getItem("wz.sbw.list") }));
  assert.ok(Math.abs(sw1.side - (sw0.side + 120)) < 3 && Number(sw1.key) === Math.round(sw1.side) && sw1.list === null, "拖动后图视角宽度被记住, 列表那份不动: " + JSON.stringify(sw1));
  await page.waitForFunction((w) => +document.querySelector(".rv-graph").getAttribute("width") > w + 60, sw0.svg, { timeout: 5000 });
  await page.dblclick(".sb-rs");
  const sw2 = await page.evaluate(() => ({ side: document.querySelector(".side").getBoundingClientRect().width, key: localStorage.getItem("wz.sbw.graph") }));
  assert.ok(Math.abs(sw2.side - sw0.side) < 3 && sw2.key === null, "双击恢复默认并清掉记录: " + JSON.stringify(sw2));

  // 移动端 (≤760px): 列表 / 图与 chat detail 二选一; 点进聊天看得到 detail, ‹ 返回列表。
  await page.setViewportSize({ width: 400, height: 760 });
  await page.goto(base + "/role?id=t-ticket", { waitUntil: "load" });
  // 深链进来直接是 detail (窄屏 .reading); 先点 ‹ 回到列表 / 图那一页。
  await page.click("#tb-back");
  await page.click('[data-side="list"]');   // 视图记在 localStorage: 上面停在图
  await page.waitForSelector(".rv-list .ci", { timeout: 5000 });
  const vis = (sel) => page.evaluate((q) => { const e = document.querySelector(q); return !!e && getComputedStyle(e).display !== "none"; }, sel);
  assert.equal(await vis(".side"), true, "窄屏默认看到列表");
  assert.equal(await vis(".main"), false, "窄屏默认不显示 detail");
  await page.click(".rv-list .ci");
  await page.waitForSelector(".rv-msg", { timeout: 5000 });
  assert.equal(await vis(".main"), true, "点进聊天后窄屏能看到 chat detail");
  assert.equal(await vis(".side"), false, "进入 detail 后列表收起");
  await page.click("#tb-back");
  assert.equal(await vis(".side"), true, "‹ 返回列表");
  assert.equal(await vis(".main"), false);

  // 手机: room detail 点返回 (popstate 的 list 格) 后, URL 要跟着当前选中走, 不是压栈时的旧 URL。
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=", { waitUntil: "load" });
  await ttlIs("alice 的全部聊天记录");
  await page.click("#tb-back");   // history.back → 回列表
  await page.waitForFunction(() => !document.querySelector("#app").classList.contains("reading"), null, { timeout: 5000 });
  await page.click('.rv-list .ci[data-room="' + G + '"]');
  await ttlIs("群G");
  assert.equal(q().get("room"), G);
  await page.goBack();   // 系统返回: 回列表, 选中 (列表高亮) 仍是 G
  await page.waitForFunction(() => !document.querySelector("#app").classList.contains("reading"), null, { timeout: 5000 });
  assert.deepEqual(await ciOn(), [G], "返回列表后选中态没变");
  assert.equal(q().get("room"), G, "URL 与选中态一致 (复制 / 刷新不丢选中): " + page.url());
  // 手机上取消选中的唯一入口: 列表里再点选中的 room = 取消选中并进入 detail (role 的全部记录), 不再是「回 detail 但保持选中」。
  await page.click('.rv-list .ci[data-room="' + G + '"]');
  await ttlIs("alice 的全部聊天记录");
  assert.equal(await page.evaluate(() => document.querySelector("#app").classList.contains("reading")), true, "点选中项: 进入 detail");
  assert.equal(q().get("room"), "", "取消选中: URL room= 空");
  assert.deepEqual(await ciOn(), [], "列表无高亮");

  // 手机: 成员栏默认收着; detail 头右侧「成员 N」入口 (有待交代带红点) 点开 = 同一份成员栏铺成底部抽屉, ✕ 收回, 点待交代条目 = 关抽屉并落到那条消息。
  await page.goto(base + "/role?id=t-ticket&role=" + enc(TA) + "&room=" + enc(G), { waitUntil: "load" });
  await ttlIs("群G");
  const gsVis = () => page.evaluate(() => { const g = document.querySelector("#gside"); return !g.hidden && getComputedStyle(g).display !== "none"; });
  assert.equal(await gsVis(), false, "手机: 成员栏默认不占位");
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector("#gs-open")).display !== "none" && !!document.querySelector("#gs-open .gs-pip")), true, "手机: 有「成员」入口, 有待交代带红点");
  await page.click("#gs-open");
  assert.equal(await gsVis(), true, "点入口: 抽屉出来");
  const sheet = await page.evaluate(() => { const r = document.querySelector("#gside").getBoundingClientRect(); return { bottom: Math.round(r.bottom), vh: innerHeight, w: Math.round(r.width), vw: innerWidth, items: document.querySelectorAll("#gside .gs-item").length }; });
  assert.ok(sheet.bottom === sheet.vh && sheet.w === sheet.vw && sheet.items === 3, "抽屉贴底铺满宽, 成员都在: " + JSON.stringify(sheet));
  await page.click("#gside .gs-due");
  await page.click("#gside .gs-dt");
  await page.waitForFunction(() => !document.querySelector("#gside").classList.contains("sheet") && document.querySelector('.rv-msg[data-id="aa000001.3"].hit'), null, { timeout: 5000 });
  await page.click("#gs-open"); await page.click("#gs-x");
  assert.equal(await gsVis(), false, "✕ 收回抽屉");

  // ── 图的单页用例: 全新页面 (没有 localStorage), 加几间 fixture 之外的 room, 直接看图 ─────────────
  const graphOf = async (extra, win, role) => {
    globalThis.__extraRooms = extra.rooms || []; globalThis.__extraNodes = extra.nodes || [];
    const pg = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    await pg.addInitScript((w) => { localStorage.setItem("corps.role.side", "graph"); if (w !== undefined) localStorage.setItem("corps.role.winMin", String(w)); }, win);
    await pg.goto(base + "/role?id=t-ticket" + (role ? "&role=" + encodeURIComponent(role) : "") + "&room=", { waitUntil: "load" });
    await pg.waitForSelector(".rv-person", { timeout: 5000 });
    await pg.waitForTimeout(300);
    const read = await pg.evaluate(() => ({
      rooms: [...document.querySelectorAll(".rv-room")].map((n) => n.querySelector("text").textContent.trim()),
      roomIds: [...document.querySelectorAll(".rv-room")].map((n) => n.getAttribute("data-room")),
      // 视角节点 (👁 标记所在) 的名字 / 它有几条边
      pov: [...document.querySelectorAll(".rv-person")].filter((e) => e.classList.contains("on")).map((e) => e.querySelector(".rv-nm").textContent.trim()),
      people: [...document.querySelectorAll(".rv-person .rv-nm")].map((t) => t.textContent.trim()).sort(),
      direct: [...document.querySelectorAll('line.rv-hit[data-edge^="d|"]')].map((l) => l.getAttribute("data-link")),
      // 每个 wizard 节点的实际填充 / 描边虚线 (computed): 冷 = 白底, 休眠且冷 = 白底虚线
      fills: Object.fromEntries([...document.querySelectorAll(".rv-person.wizard")].map((e) => {
        const cs = getComputedStyle(e.querySelector(".sh"));
        return [e.querySelector(".rv-nm").textContent.trim(), { fill: cs.fill, dashed: cs.strokeDasharray !== "none", cls: e.getAttribute("class") }];
      })),
    }));
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__extraNodes = [];
    return read;
  };
  // 1) 单聊 (HM: 一个人 + 一个 wizard 的 wecom-dm, 上面已入 ROOMS) = 💬; 多人群 = 👥; 只有 wizard 的 ≥3 人 adhoc = 👮。
  const ADHOC = "adhoc:abc123";
  const adhoc = roomFact(ADHOC, "adhoc", [A, B, C].map((id, i) => ({ who: who("wizard", id), name: "w" + i, via: "invite", since: 9 + i, ord: i + 1, host: i === 0 })), who("wizard", A));
  const icoG = await graphOf({ rooms: [adhoc], nodes: [] });
  const icoOf = (id) => icoG.rooms[icoG.roomIds.indexOf(id)].split(" ")[0];
  assert.deepEqual([icoOf(G), icoOf(HM), icoOf(ADHOC)], ["👥", "💬", "👮"], "群 G 👥 / 单聊 HM 💬 / 三 wizard adhoc 👮: " + JSON.stringify(icoG));

  // 3) 可见性只有一条规则: 窗口内有消息的 room (最后一条消息在窗口内; 「全部」= 所有 room) → 它的成员及连线。
  //    不在任何这种 room 里的会话不显示: 没有「活跃 / 在跑 / 未读 / 未决 duty」的例外 (唯一保留的是正在看的 room, 见上面「选中的 room 滑出时间窗」)。
  const LEO = "w" + "7".padStart(12, "0");
  const leoNode = { target: "uid:" + LEO, kind: "wizard", uid: LEO, name: "leolane", label: "leolane", base: "", tag: "", chat: "", busy: false, alive: false, lastTs: Date.now() - 3 * 86400000, rels: [] };
  const leoDm = (at, over) => ({ ...roomFact("dm:" + [A, LEO].sort().join("|"), "dm", [
    { who: who("wizard", A), name: "alice", via: "founder", since: 30, ord: 1, host: true },
    { who: who("wizard", LEO), name: "leolane", via: "invite", since: 31, ord: 2, host: false },
  ], who("wizard", A), at), ...over });
  const oldAt = Date.now() - 3 * 86400000;
  const leoOld = await graphOf({ rooms: [leoDm(oldAt, { openDuties: 1, unread: 3 })], nodes: [leoNode] });
  assert.ok(!leoOld.people.includes("leolane"), "dm 最后一条消息在窗口外 (哪怕带未决 duty / 未读): 不展示: " + JSON.stringify(leoOld));
  assert.ok(!leoOld.direct.some((id) => id.includes(LEO)) && !leoOld.roomIds.some((id) => id.includes(LEO)), "那间 dm 一条线 / 一个节点都不画: " + JSON.stringify(leoOld));
  const leoAll = await graphOf({ rooms: [leoDm(oldAt, {})], nodes: [leoNode] }, 0);
  assert.ok(leoAll.people.includes("leolane"), "选「全部」= 所有 room: 展示: " + JSON.stringify(leoAll));
  const leoNew = await graphOf({ rooms: [leoDm(Date.now() - 60_000, {})], nodes: [leoNode] });
  assert.ok(leoNew.people.includes("leolane") && leoNew.direct.includes("dm:" + [A, LEO].sort().join("|")), "两人 dm 窗口内有消息: 成员展示, 画成直连线 (不画 room 节点): " + JSON.stringify(leoNew));
  assert.ok(!leoNew.roomIds.some((id) => id.includes(LEO)), "两人 dm 不画 room 节点");
  assert.ok(leoNew.direct.includes("dm:w000000000001|w000000000002"), "alice—bob 的 dm 照旧画成直连线 (base fixture)");
  const leoActive = await graphOf({ rooms: [leoDm(oldAt, {})], nodes: [{ ...leoNode, lastTs: Date.now() - 60_000, busy: true, alive: true }] });
  assert.ok(!leoActive.people.includes("leolane"), "只在 turn 里干活 (最近动静在窗口内 / 正在跑) 但没有窗口内消息的 room: 不展示: " + JSON.stringify(leoActive));
  const bigOld = roomFact("adhoc:old3", "adhoc", [A, B, LEO].map((id, i) => ({ who: who("wizard", id), name: "n" + i, via: "invite", since: 40 + i, ord: i + 1, host: i === 0 })), who("wizard", A), oldAt);
  const leoBig = await graphOf({ rooms: [{ ...bigOld, openDuties: 1 }], nodes: [leoNode] });
  assert.ok(!leoBig.people.includes("leolane"), "多人 room 窗口外 (留着未决 duty 也一样): 成员不展示: " + JSON.stringify(leoBig));
  const bigFresh = await graphOf({ rooms: [{ ...bigOld, last: { seq: 1, at: Date.now() - 1000 } }], nodes: [leoNode] });
  assert.ok(bigFresh.people.includes("leolane") && bigFresh.roomIds.includes("adhoc:old3"), "多人 room 窗口内有消息: room 节点 + 成员展示: " + JSON.stringify(bigFresh));

  // 2) 缓存冷 = 节点填充变白, 叠加在空闲 / 休眠上; 工作中不受影响。
  const WHITE = "rgb(255, 255, 255)";
  const mk = (i, name, over) => ({ target: "uid:" + "w" + String(40 + i).padStart(12, "0"), kind: "wizard", uid: "w" + String(40 + i).padStart(12, "0"), name, label: name, base: "", tag: "", chat: "", busy: false, alive: true, lastTs: Date.now() - 60_000, rels: [], ...over });
  const coldNodes = [
    mk(1, "idleWarm", { cacheCold: false }), mk(2, "idleCold", { cacheCold: true }),
    mk(3, "sleepWarm", { alive: false, lastTs: Date.now() - 30_000 }), mk(4, "sleepCold", { alive: false, lastTs: Date.now() - 3600_000 }),
    mk(5, "workCold", { busy: true, known: true, cacheCold: true }),
  ];
  const coldRoom = roomFact("adhoc:cold1", "adhoc", coldNodes.map((n, i) => ({ who: who("wizard", n.uid), name: n.name, via: "invite", since: 20 + i, ord: i + 1, host: i === 0 })), who("wizard", coldNodes[0].uid));
  const cold = (await graphOf({ rooms: [coldRoom], nodes: coldNodes })).fills;
  assert.equal(cold.idleWarm.fill, "rgb(228, 231, 236)", "空闲且缓存热 = 灰: " + JSON.stringify(cold.idleWarm));
  assert.equal(cold.idleCold.fill, WHITE, "空闲且冷 = 白底: " + JSON.stringify(cold.idleCold));
  assert.equal(cold.idleCold.dashed, false, "空闲且冷的描边仍是实线");
  assert.equal(cold.sleepWarm.fill, "rgb(246, 247, 249)", "休眠且 (估计) 缓存热 = 休眠灰: " + JSON.stringify(cold.sleepWarm));
  assert.equal(cold.sleepCold.fill, WHITE, "休眠且冷 = 白底: " + JSON.stringify(cold.sleepCold));
  assert.equal(cold.sleepCold.dashed, true, "休眠且冷 = 白底虚线");
  assert.equal(cold.workCold.fill, "rgb(45, 164, 78)", "工作中不受冷影响 (仍是绿): " + JSON.stringify(cold.workCold));

  // 聪明程度 = 多边形边数: 1 级三角 · 2 级四边 · 3 级五边 · 4 级六边 · 5 级圆; 没有 smarts = 五边形; 大小统一。
  const polyNodes = [1, 2, 3, 4, 5, 0].map((lv, i) => mk(10 + i, "poly" + lv, lv ? { smarts: { level: lv, tier: "x" } } : {}));
  const polyRoom = roomFact("adhoc:poly1", "adhoc", polyNodes.map((n, i) => ({ who: who("wizard", n.uid), name: n.name, via: "invite", since: 50 + i, ord: i + 1, host: i === 0 })), who("wizard", polyNodes[0].uid));
  globalThis.__extraRooms = [polyRoom]; globalThis.__extraNodes = polyNodes;
  const polyPg = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await polyPg.addInitScript(() => localStorage.setItem("corps.role.side", "graph"));
  await polyPg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
  await polyPg.waitForSelector(".rv-person", { timeout: 5000 });
  await polyPg.waitForTimeout(300);
  const polys = await polyPg.evaluate(() => Object.fromEntries([...document.querySelectorAll(".rv-person.wizard")].map((e) => {
    const sh = e.querySelector(".sh");
    return [e.querySelector(".rv-nm").textContent.trim(), sh.tagName.toLowerCase() === "polygon" ? sh.getAttribute("points").trim().split(/\s+/).length : sh.tagName.toLowerCase() === "circle" ? "circle:" + sh.getAttribute("r") : "?"];
  })));
  await polyPg.close(); globalThis.__extraRooms = []; globalThis.__extraNodes = [];
  assert.deepEqual([polys.poly1, polys.poly2, polys.poly3, polys.poly4, polys.poly5, polys.poly0], [3, 4, 5, 6, "circle:10", 5], "边数 3/4/5/6/圆, 无档位 = 五边形: " + JSON.stringify(polys));

  // 帽子: 一个节点只戴一顶 —— 领主 (steward) 戴领主冠 (即使同时是 host / lead), 非领主的 host / lead 戴队长帽, 都不是 = 光头; 老快照没有 steward 字段 = 按非领主画, 不出皇冠。
  const hatNodes = [mk(30, "lordy", { steward: true, lead: true }), mk(31, "hosty", {}), mk(32, "leady", { lead: true }), mk(33, "plain", {}), mk(34, "oldsnap", {})];
  const hatMem = (ns, hostIdx, since) => ns.map((n, i) => ({ who: who("wizard", n.uid), name: n.name, via: "invite", since: since + i, ord: i + 1, host: i === hostIdx }));
  // room1: 领主 lordy 是 host (又是 lead) + plain + oldsnap; room2: 非领主 hosty 是 host + leady (lead) + 一个人 (只有两个 wizard 的 room 会收成直连线, 没有 room 节点, 也就没有 host 边)。
  const hatRooms = [
    roomFact("adhoc:hat1", "adhoc", hatMem([hatNodes[0], hatNodes[3], hatNodes[4]], 0, 60), who("wizard", hatNodes[0].uid)),
    roomFact("adhoc:hat2", "adhoc", [...hatMem([hatNodes[1], hatNodes[2]], 0, 70), { who: who("human", "U1"), name: "张三", via: "inbound", since: 75, ord: 3, host: false }], who("wizard", hatNodes[1].uid)),
  ];
  globalThis.__extraRooms = hatRooms; globalThis.__extraNodes = hatNodes;
  const hatPg = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await hatPg.addInitScript(() => localStorage.setItem("corps.role.side", "graph"));
  await hatPg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
  await hatPg.waitForSelector(".rv-person", { timeout: 5000 });
  await hatPg.waitForTimeout(300);
  const hats = await hatPg.evaluate(() => Object.fromEntries([...document.querySelectorAll(".rv-person.wizard")].map((e) => [e.querySelector(".rv-nm").textContent.trim(), {
    lord: e.querySelectorAll(".rv-lord").length, cap: e.querySelectorAll(".rv-captain").length, tip: (e.querySelector("title") || {}).textContent || "",
  }])));
  // 领主兼 host: 节点只有皇冠, room 胶囊上一律不画帽子 (领主 host 与非领主 host 的 room 都一样); host 边是粗边 (.rv-edge.host)。
  const caps = await hatPg.evaluate(() => ({
    hat1: document.querySelectorAll('.rv-room[data-room="adhoc:hat1"] .rv-captain, .rv-room[data-room="adhoc:hat1"] .rv-lord').length,
    hat2: document.querySelectorAll('.rv-room[data-room="adhoc:hat2"] .rv-captain, .rv-room[data-room="adhoc:hat2"] .rv-lord').length,
    hostEdges: [...document.querySelectorAll(".rv-gedges .rv-edge.host")].map((e) => [e.getAttribute("class"), parseFloat(getComputedStyle(e).strokeWidth)]),
    plainW: [...document.querySelectorAll(".rv-gedges .rv-edge:not(.host):not(.direct)")].map((e) => parseFloat(getComputedStyle(e).strokeWidth)),
  }));
  const legend = await hatPg.evaluate(() => [...document.querySelectorAll(".rv-legend > span")].map((e) => ({ t: e.textContent.trim(), title: e.getAttribute("title") || "", lord: e.querySelectorAll("svg.rv-lord").length, cap: e.querySelectorAll("svg.rv-captain").length, edge: e.querySelectorAll("svg line.rv-edge.host").length })));
  if (process.env.HAT_SHOT) await hatPg.screenshot({ path: process.env.HAT_SHOT });
  await hatPg.close(); globalThis.__extraRooms = []; globalThis.__extraNodes = [];
  assert.deepEqual([hats.lordy.lord, hats.lordy.cap], [1, 0], "领主 (兼 lead) 只戴领主冠: " + JSON.stringify(hats.lordy));
  assert.deepEqual([hats.hosty.lord, hats.hosty.cap], [0, 1], "非领主的 host 戴队长帽: " + JSON.stringify(hats.hosty));
  assert.deepEqual([hats.leady.lord, hats.leady.cap], [0, 1], "非领主的 lead 戴队长帽: " + JSON.stringify(hats.leady));
  assert.deepEqual([hats.plain.lord, hats.plain.cap, hats.oldsnap.lord, hats.oldsnap.cap], [0, 0, 0, 0], "普通成员 / 老快照 (无 steward 字段) 不戴帽: " + JSON.stringify(hats));
  assert.deepEqual([caps.hat1, caps.hat2], [0, 0], "room 胶囊里没有任何帽子: " + JSON.stringify(caps));
  assert.ok(caps.hostEdges.length >= 2 && caps.hostEdges.every((x) => x[1] >= 2.5), "host 边是粗边: " + JSON.stringify(caps.hostEdges));
  assert.ok(caps.plainW.length && caps.plainW.every((w) => w < 2), "普通成员边仍是细线: " + JSON.stringify(caps.plainW));
  assert.match(hats.lordy.tip, /领主/); assert.match(hats.lordy.tip, /领主 · 队长 \(host \/ lead\)/, "tooltip 写身份全集");
  assert.match(hats.hosty.tip, /队长 \(host\)/); assert.match(hats.leady.tip, /队长 \(lead\)/); assert.doesNotMatch(hats.leady.tip, /领主/);
  assert.ok(legend.some((x) => /领主/.test(x.t) && x.lord === 1 && /领主冠/.test(x.title)), "图例有「领主」(皇冠): " + JSON.stringify(legend));
  assert.ok(legend.some((x) => /host 边/.test(x.t) && x.edge === 1), "图例有「host 边」(粗边): " + JSON.stringify(legend));
  assert.ok(legend.some((x) => /队长 \(room host \/ lead\)/.test(x.t) && x.cap === 1 && /host/.test(x.title) && /lead/.test(x.title)), "图例有「队长」(队长帽), title 写清 host / lead: " + JSON.stringify(legend));
  assert.ok(!legend.some((x) => /^host$|^lead$/.test(x.t)), "旧的 host / lead 图例项已去掉");

  // 4) 时间范围 A: 成员栏里窗口外才发过言的成员整行淡灰, 窗口内的不灰; 选「全部」后都不灰; 图不动 (同样的节点数)。
  globalThis.__staleMembers = [B];
  const pgA = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await pgA.goto(base + "/role?id=t-ticket&room=" + encodeURIComponent(G), { waitUntil: "load" });
  await pgA.waitForSelector("#gside .gs-item", { timeout: 5000 });
  const quiet = () => pgA.evaluate(() => [...document.querySelectorAll("#gside .gs-item")].map((it) => [it.querySelector(".nm").textContent, it.classList.contains("out"), getComputedStyle(it.querySelector(".nm")).color]));
  const q2d = await quiet();
  assert.deepEqual(q2d.filter((x) => x[1]).map((x) => x[0]), ["bob"], "2d: 只有 3 天前才发过言的 bob 淡灰: " + JSON.stringify(q2d));
  // (fixture 的外壳没有 chat.css 的 --faint 变量, 算出来的颜色比不了: 灰度由截图验, 这里只验 class 与悬停提示)
  assert.match(await pgA.evaluate(() => document.querySelector("#gside .gs-item.out").getAttribute("title")), /窗口 \(2d\) 内没有发言/, "悬停说明原因");
  await pgA.click('[data-side="graph"]');
  await pgA.waitForSelector(".rv-person", { timeout: 5000 });
  await pgA.click(".convs-h .sp[data-dd=win] .sp-btn");
  await pgA.click('.convs-h .sp[data-dd=win] .sp-it[data-v="0"]');
  await pgA.waitForFunction(() => document.querySelectorAll("#gside .gs-item.out").length === 0, null, { timeout: 5000 });
  await pgA.close();
  globalThis.__staleMembers = undefined;

  // 5) 图的范围只看「窗口内有消息」: 窗口外的 room 即使视角 (alice) 有未读 / 视角不是成员却被服务端数出「未读」, 图里都不画 (列表另有口径)。
  const mem3 = (ids) => ids.map((id, i) => ({ who: who("wizard", id), name: "m" + i, via: "invite", since: 50 + i, ord: i + 1, host: i === 0 }));
  const unreadMine = { ...roomFact("adhoc:unmine", "adhoc", mem3([A, B, C]), who("wizard", A), oldAt), last: { seq: 9, at: oldAt }, unread: 2 };   // unreadOf 会按 last.seq 封顶, 所以 seq 要 ≥ 未读数
  const unreadNot = { ...roomFact("adhoc:unnot", "adhoc", mem3([B, C, LEO]), who("wizard", B), oldAt), unread: 5 };
  const quietOld = { ...roomFact("adhoc:quiet", "adhoc", mem3([A, B, C]), who("wizard", A), oldAt), unread: 0 };
  const unr = await graphOf({ rooms: [unreadMine, unreadNot, quietOld], nodes: [leoNode] });
  assert.ok(!unr.roomIds.includes("adhoc:unmine"), "窗口外、哪怕视角 alice 有未读: 图里不画: " + JSON.stringify(unr));
  assert.ok(!unr.roomIds.includes("adhoc:unnot"), "窗口外、视角不是成员: 不画: " + JSON.stringify(unr));
  assert.ok(!unr.roomIds.includes("adhoc:quiet"), "窗口外、没未读: 不画: " + JSON.stringify(unr));

  // 6C) 选中的 role 不在任何可见 room 里: 图里仍画它, 作为带 👁 的孤立节点。(李四只在 3 天前的 OLD 群里, 默认 2d 看不见那个群)
  const lone = await graphOf({ rooms: [], nodes: [] }, undefined, "human:U2");
  assert.ok(lone.people.includes("李四"), "视角 (李四) 的所有 room 都在窗口外: 仍画成节点 " + JSON.stringify(lone));
  assert.deepEqual(lone.pov, ["李四"], "且 👁 标记在它身上: " + JSON.stringify(lone));
  assert.ok(!lone.roomIds.includes(OLD), "它那间窗口外的群照旧不画: " + JSON.stringify(lone));
  const notLone = await graphOf({ rooms: [], nodes: [] });   // 默认视角 alice 本来就在图里: 不重复补节点
  assert.equal(notLone.people.filter((n) => n === "alice").length, 1, "视角已在图里不重复画: " + JSON.stringify(notLone));
  assert.deepEqual(notLone.pov, ["alice"]);
  // 6D) 列表角标与图上红点是同一个未读数; 原来角标上的未决 duty 数挪进悬停提示。
  const dutyRoom = { ...roomFact("adhoc:duty3", "adhoc", mem3([A, B, C]), who("wizard", A)), openDuties: 3, unread: 0 };
  const unreadRecent = { ...unreadMine, last: { seq: 9, at: Date.now() - 60_000 } };   // 图只画窗口内有消息的 room, 红点要在窗口内的 room 上看
  globalThis.__extraRooms = [unreadRecent, dutyRoom]; globalThis.__extraNodes = [];
  const pgD = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await pgD.addInitScript(() => localStorage.setItem("corps.role.side", "graph"));
  await pgD.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
  await pgD.waitForSelector(".rv-room", { timeout: 5000 });
  await pgD.waitForTimeout(300);
  const dotsOf = () => pgD.evaluate(() => Object.fromEntries([...document.querySelectorAll(".rv-room")].map((n) => [n.getAttribute("data-room"), (n.querySelector(".rv-un text") || {}).textContent || ""])));
  const dots = await dotsOf();
  await pgD.click('[data-side="list"]');
  await pgD.waitForSelector(".rv-list .ci", { timeout: 5000 });
  const badges = await pgD.evaluate(() => ({
    nums: Object.fromEntries([...document.querySelectorAll(".rv-list .ci")].map((b) => [b.getAttribute("data-room"), (b.querySelector(".ub") || {}).textContent || ""])),
    tip: document.querySelector('.rv-list .ci[data-room="adhoc:duty3"]').getAttribute("title"),
    unTip: (document.querySelector('.rv-list .ci[data-room="adhoc:unmine"] .ub') || {}).title,
  }));
  assert.equal(badges.nums["adhoc:unmine"], "2", "列表角标 = 未读数: " + JSON.stringify(badges));
  assert.equal(dots["adhoc:unmine"], "2", "图上红点同一个数: " + JSON.stringify(dots));
  assert.equal(badges.nums[HM], dots[HM], "两处一致 (HM): " + JSON.stringify([badges.nums, dots]));
  assert.equal(badges.nums["adhoc:duty3"], "", "只有未决 duty、没有未读 → 列表不再画角标");
  assert.match(badges.tip, /未决 duty 3 件/, "duty 数在悬停提示里: " + badges.tip);
  assert.match(badges.unTip, /未读 2 条/, "角标悬停: " + badges.unTip);
  await pgD.close();
  globalThis.__extraRooms = []; globalThis.__extraNodes = [];

  // ── 图里点 room 的选中规则: 视角 role 在该 room 里 = 有关联 (role 保留); 不在 = 无关联 (清旧 role 选中, 视角换成该 room 的成员) ──
  {
    const ZZ = "adhoc:zz0001";
    globalThis.__extraRooms = [roomFact(ZZ, "adhoc", [
      { who: who("wizard", B), name: "bob", via: "founder", since: 20, ord: 1, host: true },
      { who: who("human", "U2"), name: "李四", via: "invite", since: 21, ord: 2, host: false },
    ], who("wizard", B))];
    globalThis.__extraNodes = [];
    const pg = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    await pg.addInitScript(() => localStorage.setItem("corps.role.side", "graph"));
    await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pg.waitForSelector('.rv-room[data-room="' + ZZ + '"]', { timeout: 5000 });
    await pg.waitForTimeout(300);
    const sel = () => pg.evaluate(() => ({
      pov: [...document.querySelectorAll(".rv-person.on .rv-nm")].map((e) => e.textContent.trim()),
      rooms: [...document.querySelectorAll(".rv-room.on")].map((e) => e.getAttribute("data-room")),
    }));
    const settle = async (pred, msg) => { try { await pg.waitForFunction(pred.fn, pred.arg, { timeout: 4000 }); } catch (e) { assert.fail(msg + ": " + JSON.stringify(await sel())); } };
    const start = await sel();
    assert.deepEqual(start.pov, ["alice"], "起点: 视角是 alice: " + JSON.stringify(start));
    // role → room, 有关联 (alice 在群 G 里): role 保留, G 选中。
    await pg.click('.rv-room[data-room="' + G + '"]');
    await settle({ fn: (g) => document.querySelector('.rv-room.on[data-room="' + g + '"]'), arg: G }, "点 G 后 G 选中");
    assert.deepEqual((await sel()).pov, ["alice"], "有关联: 视角 alice 保留");
    // room → room, 无关联 (alice 不在 ZZ 里): 视角清掉换成 ZZ 的 host (bob), 只剩 ZZ 选中。
    await pg.click('.rv-room[data-room="' + ZZ + '"]');
    await settle({ fn: (z) => document.querySelector('.rv-room.on[data-room="' + z + '"]') && [...document.querySelectorAll(".rv-person.on .rv-nm")].some((e) => e.textContent.trim() === "bob"), arg: ZZ }, "点 ZZ 后视角换成 bob");
    assert.deepEqual(await sel(), { pov: ["bob"], rooms: [ZZ] }, "无关联: alice 的选中被清掉, 只剩 ZZ + 它自己的成员");
    // room → role, 有关联 (bob 在 ZZ 里就是视角本人; 点 ZZ 里的人 U2 → 人节点也是成员): room 保留。
    await pg.click('.rv-person[data-node="human:U2"]');
    await settle({ fn: () => [...document.querySelectorAll(".rv-person.on .rv-nm")].some((e) => e.textContent.trim() === "李四"), arg: null }, "点 ZZ 的成员 李四 后视角换成李四");
    assert.deepEqual(await sel(), { pov: ["李四"], rooms: [ZZ] }, "有关联: 选中的 room 保留, 视角换成成员");
    // room → role, 无关联 (alice 不在 ZZ 里): room 选中清掉, 只剩 alice。
    await pg.click('.rv-person[data-node="uid:' + A + '"], .rv-person.wizard:has(.rv-nm:text-is("alice"))');
    await settle({ fn: () => !document.querySelector(".rv-room.on") && [...document.querySelectorAll(".rv-person.on .rv-nm")].some((e) => e.textContent.trim() === "alice"), arg: null }, "点无关联的 alice 后 ZZ 选中被清");
    assert.deepEqual(await sel(), { pov: ["alice"], rooms: [] }, "无关联: room 选中被清, 只剩 alice");
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__extraNodes = [];
  }

  // ── 频道 / 帖子 / monitor: room 都是普通节点, 同一频道的 room 由一个框框起来 (不再有指向频道 room 的弱连线), monitor 虚线、不戴礼帽 ──
  {
    const CH = "chat:CiCMchan", P = "chat:opkPost1", MU = "w" + "9".padStart(12, "0");
    globalThis.__extraRooms = [
      roomFact(CH, "channel", [{ who: who("wizard", MU), name: "mon", via: "invite", since: 1, ord: 1, host: false, role: "monitor" }], undefined),
      { ...roomFact(P, "topic-post", [{ who: who("wizard", A), name: "alice", via: "founder", since: 1, ord: 1, host: true }, { who: who("wizard", MU), name: "mon", via: "invite", since: 1, ord: 2, host: false, role: "monitor" }], who("wizard", A)), channel: { id: "CiCMchan", name: "研发频道" }, rootPost: "p1" },
    ];
    // 频道框标题的名字只认 W.channels 或频道自己 room 的人起 title (room.channel.name 可能掺了 cwd 自动名, 前端不再用它) —— 所以频道名要从 channels 供。
    globalThis.__channels = [{ id: "CiCMchan", name: "研发频道" }];
    globalThis.__extraNodes = [{ target: "chat:CiCMchan#monitor", kind: "wizard", uid: MU, name: "mon", label: "mon", base: CH, tag: "monitor", chat: "", busy: false, alive: true, lastTs: T0 + 5000, rels: [] }];
    const pg = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    await pg.addInitScript(() => { localStorage.setItem("corps.role.side", "graph"); });
    await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
    await pg.waitForSelector(".rv-room", { timeout: 5000 });
    await pg.waitForTimeout(400);
    const ch = await pg.evaluate(() => ({
      tips: [...document.querySelectorAll(".rv-room > title")].map((t) => t.textContent),
      chanEdges: document.querySelectorAll(".rv-edge.chan").length,
      frames: [...document.querySelectorAll(".rv-frame")].map((f) => f.getAttribute("data-channel")),
      frameTitles: [...document.querySelectorAll(".rv-ftl")].map((t) => t.textContent),
      archs: document.querySelectorAll(".rv-room.arch").length,
      monNodes: document.querySelectorAll(".rv-person.mon").length,
      monEdges: document.querySelectorAll(".rv-edge.mon").length,
      monChips: [...document.querySelectorAll(".rv-ftl .fm")].map((t) => t.textContent),
      monHat: document.querySelectorAll(".rv-person.mon .rv-captain, .rv-person.mon .rv-lord").length,
      containers: document.querySelectorAll(".rv-room .rv-room").length,
      icons: Object.fromEntries([...document.querySelectorAll(".rv-room")].map((n) => [n.getAttribute("data-room"), n.querySelector("text").textContent.trim().split(" ")[0]])),
    }));
    assert.ok(ch.tips.some((t) => t.includes("频道")), "频道 room 是普通节点, 类型在 tooltip: " + JSON.stringify(ch.tips));
    assert.ok(ch.tips.some((t) => t.includes("帖子") && t.includes("频道 研发频道")), "帖子 tooltip 带所属频道");
    assert.equal(ch.chanEdges, 0, "不再有「帖子 → 频道 room」的弱连线 (归属由框表达)");
    assert.deepEqual(ch.frames, ["CiCMchan"], "帖子 room 带 channel → 画出它的频道框: " + JSON.stringify(ch.frames));
    assert.ok(/研发频道/.test(ch.frameTitles[0]) && /未绑领主/.test(ch.frameTitles[0]) && !/🎩/.test(ch.frameTitles[0]), "框标题 = 频道名 + 未绑领主 (文字里没有 🎩): " + JSON.stringify(ch.frameTitles));
    assert.equal(ch.archs, 1, "kind=channel 的旧频道 room 是存档样式 (.arch)");
    // af57f65: monitor 不再上关系图 (没有节点、没有连线), 只在频道框标题里以 👁 chip 露面 (可点)。
    assert.equal(ch.monNodes, 0, "monitor 不是图上节点");
    assert.equal(ch.monEdges, 0, "monitor 与 room 之间没有连线");
    assert.equal(ch.monChips.length, 1, "频道框标题里有一枚 monitor 的 👁 chip: " + JSON.stringify(ch.monChips));
    assert.match(ch.monChips[0], /👁 mon/, "chip 写 monitor 的名字");
    assert.equal(ch.monHat, 0, "monitor 不戴帽子 (领主冠 / 队长帽)");
    assert.equal(ch.containers, 0, "room 节点之间不嵌套 (框是图层, 不是 room 节点)");
    assert.deepEqual([ch.icons[CH], ch.icons[P]], ["#️⃣", "📄"], "频道 #️⃣ / 帖子 📄, 与群聊 👥 分开: " + JSON.stringify(ch.icons));
    // 列表头像也换成频道 / 帖子图标 (有成员时不再画成员拼块)。
    await pg.click('[data-side="list"]');
    await pg.waitForSelector(".rv-list .ci", { timeout: 5000 });
    const avatars = await pg.evaluate(() => Object.fromEntries([...document.querySelectorAll(".rv-list .ci")].map((b) => [b.getAttribute("data-room"), (b.querySelector(".av") || {}).textContent])));
    assert.deepEqual([avatars[CH], avatars[P]], ["#️⃣", "📄"], "列表头像: 频道 #️⃣ / 帖子 📄: " + JSON.stringify(avatars));
    await pg.close();
    globalThis.__extraRooms = []; globalThis.__extraNodes = []; globalThis.__channels = [];
  }

  // ── 频道框 (docs/evolve/channel-topic-rooms.md P2): 一个频道一个虚线框, 框住名下全部 room (topic room / 旧帖子 room / 存档频道 room), 窗口内没有 room 的频道不出框; 桌面与 390 宽都不溢出 ──
  {
    const demo = demoChannelWorld();
    const C1 = demo.channels[0], C2 = demo.channels[1];
    globalThis.__extraRooms = demo.rooms; globalThis.__extraNodes = demo.nodes; globalThis.__channels = demo.channels;
    globalThis.__world = { uidTargets: demo.uidTargets, chatNames: demo.chatNames, names: demo.names, humanNames: demo.humanNames };
    for (const [label, viewport] of [["桌面", { width: 1100, height: 800 }], ["窄屏", { width: 390, height: 844 }]]) {
      const pg = await browser.newPage({ viewport });
      await pg.addInitScript(() => { localStorage.setItem("corps.role.side", "graph"); localStorage.setItem("corps.role.winMin", "0"); });
      await pg.goto(base + "/role?id=t-ticket&room=", { waitUntil: "load" });
      await pg.waitForSelector(".rv-frame", { state: "attached", timeout: 5000 });
      // 窄屏深链进来直接是 detail (.reading), 先点 ‹ 回到图那一页。
      if (viewport.width <= 420) await pg.click("#tb-back");
      await pg.waitForFunction(() => document.querySelector(".rv-graph") && document.querySelector(".rv-graph").getBoundingClientRect().width > 0, null, { timeout: 5000 });
      await pg.waitForTimeout(600);
      const r = await pg.evaluate((c1) => {
        const box = (e) => { const b = e.getBoundingClientRect(); return { x0: b.left, x1: b.right, y0: b.top, y1: b.bottom }; };
        const inBox = (a, b) => a.x0 >= b.x0 - 1 && a.x1 <= b.x1 + 1 && a.y0 >= b.y0 - 1 && a.y1 <= b.y1 + 1;
        const frames = [...document.querySelectorAll(".rv-frame")].map((f) => ({ id: f.getAttribute("data-channel"), cls: f.getAttribute("class"), rect: box(f.querySelector("rect")), tip: f.querySelector("title").textContent }));
        const titles = [...document.querySelectorAll(".rv-ftl")].map((t) => ({ text: t.textContent, box: box(t) }));
        const rooms = Object.fromEntries([...document.querySelectorAll(".rv-room")].map((n) => [n.getAttribute("data-room"), { box: box(n.querySelector("rect")), text: n.querySelector("text").textContent.trim(), arch: n.classList.contains("arch") }]));
        const f1 = frames.find((f) => f.id === c1);
        const people = [...document.querySelectorAll(".rv-person")].map((n) => box(n.querySelector(".sh, .rv-emo")));
        return {
          frames, titles, rooms, f1,
          chan: document.querySelectorAll(".rv-edge.chan").length,
          hubNodes: document.querySelectorAll(".rv-node[data-channel], .rv-gnodes [data-channel]").length,
          pplInside: people.filter((p) => f1 && !(p.x1 <= f1.rect.x0 || p.x0 >= f1.rect.x1 || p.y1 <= f1.rect.y0 || p.y0 >= f1.rect.y1)).length,
          titleInFrame: frames.every((f, i) => titles[i] && titles[i].box.x1 <= f.rect.x1 + 1 && titles[i].box.x0 >= f.rect.x0 - 1),
          inFrame: Object.fromEntries(Object.entries(rooms).map(([id, v]) => [id, !!f1 && inBox(v.box, f1.rect)])),
          svgW: document.querySelector(".rv-graph").getBoundingClientRect().width,
          crowns: [...document.querySelectorAll(".rv-ftcrown")].map((g) => { const b = g.getBoundingClientRect(); return [Math.round(b.width), Math.round(b.height), g.getAttribute("display")]; }),
          frameBounds: frames.map((f) => [Math.round(f.rect.x0), Math.round(f.rect.x1)]),
        };
      }, C1.id);
      assert.equal(r.frames.length, 1, `${label}: 只为窗口内真有 room 的频道出框: ` + JSON.stringify(r.frames.map((f) => f.id)));
      assert.deepEqual(r.frames.map((f) => f.id), [C1.id]);
      assert.equal(r.chan, 0, `${label}: 没有频道弱连线`);
      assert.equal(r.hubNodes, 0, `${label}: 布局用的 hub 节点不进 DOM`);
      const inside = C1.rooms.filter((id) => r.inFrame[id]);
      assert.deepEqual(inside.sort(), C1.rooms.slice().sort(), `${label}: 框内含频道名下全部 5 个 room (3 topic + 旧帖子 + 存档): ` + JSON.stringify(r.inFrame));
      assert.equal(r.inFrame["chat:wrDemoGroup"], false, `${label}: 普通群不在频道框里: ` + JSON.stringify({ f: r.f1.rect, g: r.rooms["chat:wrDemoGroup"].box, svgW: r.svgW }));
      assert.equal(r.pplInside, 0, `${label}: 人 / wizard 不压进框里`);
      assert.equal(r.frames.some((f) => f.id === C2.id), false, `${label}: 窗口内没有 room 的频道整个不出框`);
      assert.ok(r.titles.some((t) => t.text.includes("Demo 频道") && t.text.includes("领主") && !t.text.includes("🎩")), `${label}: 标题 = 频道名 + 领主 (文字里没有 🎩): ` + JSON.stringify(r.titles.map((t) => t.text)));
      assert.ok(r.crowns.length >= 1 && r.crowns.every((c) => c[0] > 5 && c[1] > 5 && c[2] !== "none"), `${label}: 绑了领主的频道框标题旁有领主冠 svg: ` + JSON.stringify(r.crowns));
      assert.equal(r.titles.some((t) => t.text.includes("空频道")), false, `${label}: 空频道连标题一起隐藏`);
      assert.equal(r.titleInFrame, true, `${label}: 标题不溢出框`);
      assert.deepEqual(Object.values(r.rooms).filter((v) => v.arch).map((v) => v.text.includes("存档")), [true], `${label}: 存档频道 room 标「存档」且是弱化样式`);
      assert.ok(r.rooms["topic:DemoC1abcdef/post-a1b2c3"].text.includes("帮我看看"), `${label}: topic room 在框内显示首条人话缩略 (不带频道名): ` + r.rooms["topic:DemoC1abcdef/post-a1b2c3"].text);
      assert.ok(!r.rooms["topic:DemoC1abcdef/post-a1b2c3"].text.includes("Demo 频道"), `${label}: 框内帖子 room 不重复频道名`);
      assert.ok(r.rooms["topic:DemoC1abcdef/post-g7h8i9"].text.includes("帖 g7h8i9"), `${label}: 没有首条人话退回「帖 xxxxxx」: ` + r.rooms["topic:DemoC1abcdef/post-g7h8i9"].text);
      // 窄屏: 每个框都落在画布 (svg) 之内, 不被边切掉。
      if (viewport.width <= 420) assert.ok(r.frameBounds.every(([x0, x1]) => x0 >= -1 && x1 <= viewport.width + 1), `${label}: 框溢出了屏幕: ` + JSON.stringify(r.frameBounds));
      if (label === "桌面") {
        // topic room 的可读名 (侧栏 / tooltip): 首条人话缩略 (同框撞名追加「· 帖xxxxxx」), 没有就「帖 xxxxxx」。
        assert.ok(r.frames.find((f) => f.id === C1.id).tip.includes("5 个 room"), "框 tooltip 说明里面有几个 room");
        await pg.click('[data-side="list"]');
        await pg.waitForSelector(".rv-list .ci", { timeout: 5000 });
        const names = await pg.evaluate(() => [...document.querySelectorAll(".rv-list .ci .t")].map((t) => t.textContent.trim()));
        assert.ok(["帮我看看这个报错 · 帖a1b2c3", "帮我看看这个报错 · 帖d4e5f6", "帖 g7h8i9", "帖 old001"].every((t) => names.includes(t)), "侧栏 topic room 名 = 首条人话缩略 / 撞名消歧 / 退回「帖 xxxxxx」: " + JSON.stringify(names));
      }
      await pg.close();
    }
    globalThis.__extraRooms = []; globalThis.__extraNodes = []; globalThis.__channels = []; globalThis.__world = undefined;
  }

  assert.equal(errs.length, 0, "全程没有页面脚本错误: " + errs.join(" / "));
  console.log("room-graph.dom: " + JSON.stringify(counts) + " —— 节点数 = room + 参与者, 过程框与 wizard 视图可点开; 左栏名片与深链选中 role 正常");
} finally {
  await browser.close();
  server.close();
}