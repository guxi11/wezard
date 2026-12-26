import assert from "node:assert/strict";
import { renderCharter, renderLeadPlaybook, renderRoster, type CharterArgs, type RosterRow } from "../daemon/wizard.js";

const base: CharterArgs = {
  self: { name: "worker", address: "worker", description: "test role", cwd: "/workspace" },
  chat: "team", principal: "user:admin", inherited: false,
  siblings: [], memory: [], chatMemory: "", workspaceMemory: "", steward: false,
  stewardBudget: 4, lead: false, tiers: [],
};

const hasHeading = (text: string, heading: string) => text.split("\n").includes(heading);
const chapter = (text: string, heading: string) => {
  const start = text.indexOf(heading);
  assert.notEqual(start, -1, `missing chapter ${heading}`);
  const next = text.indexOf("\n## ", start + heading.length);
  return text.slice(start, next < 0 ? undefined : next);
};
const charter = renderCharter(base);
assert.match(charter, /worker/);
assert.match(charter, /user:admin/);
assert.match(charter, /\/workspace/);
for (const stale of ["开工前先问", "默认兜底目录", "keep:true"]) {
  assert.ok(!charter.includes(stale), `charter must not mention retired workspace-question flow: ${stale}`);
}
for (const retired of ["tell_peer", "read_chat", "chat_members", "顶层模式", "严格模式", "RESULT:", "public:true"]) {
  assert.ok(!charter.includes(retired), `charter must not mention retired routing: ${retired}`);
}
assert.match(charter, /room_open\(\{with:\[…\], title\}\)/, "charter: 开 room 要给 title (写它在干什么)");
for (const tool of ["wizard_roster", "delegate", "chat_ask", "chat_reply", "chat_say", "room_open", "room_read", "room_watch", "handoff"]) {
  assert.ok(charter.includes(tool), `charter must advertise ${tool}`);
}
assert.ok(charter.includes("ARTIFACT:"), "charter must mention ARTIFACT:");
assert.ok(!charter.includes("wait_peer"), "charter must not name the retired wait_peer tool");
// 频道改造 (docs/evolve/channel-topic-rooms.md): 频道没有 room, 每个帖子一个 room, 回话 = 评论根帖;
// 要开新帖 = chat_say 到 chat:<topic_id> (宪章只写何时用, 机制在 chat_say 的工具描述里)。
assert.ok(charter.includes("每个帖子一个 room"), "charter: 频道 = 每个帖子一个 room");
assert.ok(charter.includes("chat_say") && charter.includes("chat:<topic_id>") && charter.includes("开新帖"), "charter: 开新帖 = chat_say 频道 id");
assert.ok(!charter.includes("没有「发新帖」"), "charter: 不再说没有发新帖这个动作");
assert.ok(charter.includes("评论回**根帖**"), "charter: 帖子 room 是评论区");

const codingChapter = chapter(charter, "## 怎么干活: 编排");
assert.ok(codingChapter.includes("**Coding 默认编排**"));
for (const fragment of ["四问全过才 light", "拿不准 standard", 'tier:"light"', "不递归派 coder"])
  assert.ok(codingChapter.includes(fragment), `coding light-default contract must include ${fragment}`);
// 回包是 JSON 文本, 不是对象 —— 不写这一句, 模型就会 `d.name` 读到 undefined, 群里写出「已经交给 .undefined」。
// 派活不复述人的原话 (2026-11-25 人报): 接活者同在这个 room 就只写补充, 要指就写消息 id。
for (const fragment of ["多步的活默认开一个跟进 room", "只有需要人和执行者直接对话", "不提前合并或宣告完成", "不守着、不轮询 `peek_peer`", "不复述人的原话", "那条消息 id",
  // 回包是 JSON 文本, 不是对象 —— 不写这一句, 模型就会 `d.name` 读到 undefined, 群里写出「已经交给 .undefined」。
  "工具回包是 JSON 文本, 不是对象", "已经交给 .undefined", "派活回包里的 `said`"])
  assert.ok(codingChapter.includes(fragment), `orchestration contract must include ${fragment}`);

// worktree 并行 (docs/evolve/worktree-parallel.md): 宪章只写「何时用 + 谁合并」, 机制在 spawn_wizard 的 cwd 描述里。
for (const fragment of ["一个节点一个 worktree", "spawn_wizard({cwd, task})", "lead 按序合并", "不 push、不碰主工作区"])
  assert.ok(codingChapter.includes(fragment), `worktree guidance must include ${fragment}`);

// ultra 档硬约束 (2026-12-15): ultra 只做策略判断与关键决策, 禁止亲自 push / 做简单机械活;
// 建 ultra 时必须同时拉一个 standard 进同一 room 承担执行 —— 所有 wizard 的编排章都带这条,
// ultra 自己的宪章另有一节专属硬约束 (CharterArgs.tier === "ultra")。
const ULTRA_HEADING = "## 我是 ultra 档: 只做策略判断与关键决策 (硬约束)";
for (const fragment of ["ultra 档只做策略判断", "建 ultra 时必须同时拉一个 standard", "spawn_wizard({tier:\"standard\", room, task})", "clone_wizard({tier:\"standard\", room, task})", "delegate({tier:\"standard", "ultra 禁止亲自 push", "禁止自己做简单 / 机械的活"])
  assert.ok(codingChapter.includes(fragment), `ultra pairing rule must be in every charter: ${fragment}`);
assert.ok(!hasHeading(charter, ULTRA_HEADING), "非 ultra 档不带 ultra 专属章");
assert.ok(!hasHeading(renderCharter({ ...base, tier: "standard" }), ULTRA_HEADING), "standard 不带 ultra 专属章");
assert.ok(!hasHeading(renderCharter({ ...base, tier: "hard" }), ULTRA_HEADING), "hard 不带 ultra 专属章");
const ultra = renderCharter({ ...base, tier: "ultra" });
assert.ok(hasHeading(ultra, ULTRA_HEADING), "ultra 档宪章带专属硬约束章");
const ultraChapter = chapter(ultra, ULTRA_HEADING);
for (const fragment of ["禁止亲自执行", "不亲自 push", "不做简单 / 机械的活", "常规 coding", 'spawn_wizard({tier:"standard"', 'clone_wizard({tier:"standard"', 'delegate({tier:"standard"', "只做策略判断与关键决策", "其余下派"])
  assert.ok(ultraChapter.includes(fragment), `ultra hard-constraint chapter must include ${fragment}`);
assert.ok(renderLeadPlaybook().join("\n").includes("建 ultra 时必须同时拉一个 standard"), "lead 打法带 ultra 配对规则");

const roomChapter = chapter(charter, "## room 是唯一的沟通对象");
for (const fragment of ["终句没有任何路由语义", "完成只认 chat_reply 的 status", "被唤醒就要交代", "绑定 room 里每条消息都进企微", "不需要实时就别订阅"])
  assert.ok(roomChapter.includes(fragment), `room contract must include ${fragment}`);

for (const steward of [false, true]) {
  const rendered = renderCharter({ ...base, steward });
  assert.equal(hasHeading(rendered, "## 我是这个 room 的 host (L1)"), steward);
  assert.ok(!hasHeading(rendered, "## 本群开着顶层模式"), "顶层模式节退役");
  assert.ok(!hasHeading(rendered, "## 本群开着严格模式"), "严格模式节退役");
}
const stewardChapter = chapter(renderCharter({ ...base, steward: true }), "## 我是这个 room 的 host (L1)");
for (const fragment of ["分派、收回执、向人交代", "chat_ask", "chat_reply", "多步的活默认开一个跟进 room", "delegate"])
  assert.ok(stewardChapter.includes(fragment), `host contract must include ${fragment}`);
// 同一个 room 里 host 复述 member 的话 (2026-11-24 人报): 可见性要按 room 种类写死 —— 绑定 room 人看得见
// 每个成员的话, 关账只补新信息; dm / adhoc 人看不见, 结论才要带回主 room。
for (const fragment of [
  "绑定 room 里人看得见你和每个成员说的每一行",
  "同伴已经答过的, 别再替它转述一遍",
  "dm / adhoc 里人看不见",
])
  assert.ok(charter.includes(fragment), `charter must state room visibility: ${fragment}`);
assert.ok(
  stewardChapter.includes("它那条 done 回复已经作为群消息发给人了"),
  "host: member 的 done 回复人已经看见, 不许再复述",
);
assert.ok(
  !charter.includes("结论要人知道就用你自己的话讲"),
  "「用你自己的话讲」是复述的许可, 已换成按 room 种类区分",
);

const lead = renderCharter({ ...base, lead: true });
assert.ok(!hasHeading(charter, "## 我是这件活的 lead"));
assert.ok(hasHeading(lead, "## 我是这件活的 lead"));
assert.ok(!hasHeading(lead, "## 我是这个 room 的 host (L1)"));
const leadChapter = chapter(lead, "## 我是这件活的 lead");
for (const fragment of ["chat_reply", "chat_ask", "status"])
  assert.ok(leadChapter.includes(fragment), `lead contract must include ${fragment}`);
assert.ok(!lead.includes("RESULT:"), "lead 不再用行首 RESULT: 收口");

const renamed = renderCharter({ ...base, self: { ...base.self, address: "renamed" } });
assert.ok(renamed.includes("**`renamed`**"));
assert.ok(!renamed.includes("**`.renamed`**"));
assert.ok(!/(?:\u{1F9D9}|\u{1F46E}) renamed/u.test(renamed), "名字不带记号前缀 (回复头的记号只在「回复头自动带」那句里出现)");
assert.ok(renamed.includes("人点你写作 `.name`"));
assert.ok(renamed.includes("你给人的回复头自动带 `\u{1FAE1} 名字：`"), "回复头说明: 统一 🫡, 不随档位变");
for (const tier of ["ultra", "hard", "standard", "light", "mini"]) assert.ok(renderCharter({ ...base, tier }).includes("回复头自动带 `\u{1FAE1} 名字：`"), `${tier} 档宪章的回复头同样是 🫡`);

// ── 默认注册的 MCP 工具必须都在 charter 名册里 (charter 是唯一保证进上下文的发现层) ──
const toolNames = async (): Promise<string[]> => {
  const { createCorpsServer } = await import("../mcp/tools.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createCorpsServer();
  const client = new Client({ name: "probe", version: "0" }, { capabilities: {} });
  const [t1, t2] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(t1), client.connect(t2)]);
  return (await client.listTools()).tools.map((x) => x.name);
};
// `plan_create/get/list/update` → plan_create plan_get plan_list plan_update
const expandSlashForms = (text: string) =>
  text.replace(/\b([a-z]+_)([a-z]+(?:\/[a-z]+)+)/g, (_m, prefix: string, rest: string) =>
    rest.split("/").map((s) => prefix + s).join(" "));
// 豁免表: 不进 charter 的默认工具, 每项写明理由; 名字若已不在工具清单里, 测试同样失败 (防腐烂)。
const charterExempt: Record<string, string> = {
  // 只给新群引导化身用, 见 daemon/onboarding.ts GUIDE_TOOLS
  onboard_bind: "onboarding guide only",
  // 只给 room 的 monitor 用, 见 daemon/wizard.ts MONITOR_TOOLS + renderMonitorCharter
  room_activate: "room monitor only",
};
{
  const registered = await toolNames();
  const advertised = new Set(expandSlashForms(renderCharter(base)).split(/[^A-Za-z0-9_]+/));
  const missing = registered.filter((n) => !advertised.has(n) && !(n in charterExempt));
  assert.deepEqual(missing, [], `default MCP tools missing from charter: ${missing.join(", ")}`);
  const stale = Object.keys(charterExempt).filter((n) => !registered.includes(n));
  assert.deepEqual(stale, [], `charterExempt names no longer registered: ${stale.join(", ")}`);
}

assert.ok(charter.includes("先判依赖图宽度"), "宪章按依赖图宽度判拆分");
assert.ok(renderLeadPlaybook().join("\n").includes("拆分看宽度"), "lead 打法含拆分看宽度");

// 面向模型的宪章文案用 corps 概念「成员」, 不再出现旧词 wizard / wezard —— 只有标识符引用
// (`spawn_wizard` / `wizard_roster` 这类工具名) 可以带 wizard。
{
  const identifier = /\b\w*_wizard\b|\bwizard_\w+/g;
  const sib = { name: "peer", address: "peer", description: "同群成员", cwd: "/workspace" };
  const variants: Record<string, string> = {
    plain: renderCharter(base),
    spawned: renderCharter({ ...base, parent: sib, siblings: [sib] }),
    cloned: renderCharter({ ...base, parent: sib, forkOf: sib, inherited: true, siblings: [sib] }),
    steward: renderCharter({ ...base, steward: true, lead: true, tier: "ultra" }),
    monitor: renderCharter({ ...base, self: { ...base.self, kind: "monitor" } }),
    apprentice: renderCharter({ ...base, self: { ...base.self, kind: "apprentice" } }),
    lead: renderLeadPlaybook().join("\n"),
  };
  for (const [name, text] of Object.entries(variants)) {
    const left = text.replace(identifier, "");
    assert.ok(!/wizard|wezard/i.test(left), `${name} 宪章除标识符引用外不该含 wizard / wezard: ${left.match(/.{0,12}(wizard|wezard).{0,12}/i)?.[0]}`);
  }
  assert.ok(variants.plain!.includes("# 你是 corps 的一名成员"), "宪章标题改成「成员」");
  assert.ok(variants.spawned!.includes("生的子成员 —— 白板起步"), "子成员出身行");
  assert.ok(variants.spawned!.includes("## 出生时同群的成员"), "出生名册章名");
}

// 术语 (0.2.2): 「类」→ 管家 (0.2.3 起叫「领主」), 「类实例」→ 分身, 原「分身」(clone) → 克隆。宪章 (含领主分身 / 有公告 /
// host / lead / 克隆几种) 与名册里不再出现「类实例」、作术语的「类」; clone 不再叫「分身」(出身行 / 名册)。
{
  const sib = { name: "peer", address: "peer", description: "同群成员", cwd: "/workspace" };
  const classed = renderCharter({ ...base, classOf: { name: "corps", role: "steward", workspace: "/workspace" }, bulletins: ["- [12:00] corps-2: 注意 X"], steward: true, lead: true });
  const cloned = renderCharter({ ...base, parent: sib, forkOf: sib, inherited: true, siblings: [sib] });
  const inherited = renderCharter({ ...base, parent: sib, inherited: true, siblings: [sib] });
  const row = (over: Partial<RosterRow>): RosterRow => ({ name: "corps-1", address: "corps-1", busy: false, alive: true, self: false, lastActivity: 0, summary: "", clones: [], ...over } as RosterRow);
  const roster = renderRoster([row({ className: "corps", clones: [{ name: "c1", address: "c1" } as never] })], Date.now());
  const rosterWithout = renderRoster([row({})], Date.now());
  const all: Record<string, string> = { plain: charter, classed, cloned, inherited, roster, lead: renderLeadPlaybook().join("\n"), host: renderCharter({ ...base, steward: true }) };
  // 「类」作术语: 排除「这类 / 一类 / 发布类 / 核对类 / 分类」等普通量词用法
  const classTerm = /(?<![这那种各哪别其人一此两之核对布每该同发分])类(?![型别似])/;
  for (const [name, text] of Object.entries(all)) {
    assert.ok(!text.includes("类实例"), `${name}: 不再出现「类实例」`);
    assert.ok(!classTerm.test(text), `${name}: 不再有作术语的「类」: ${text.match(/.{0,10}(?<![这那种各哪别其人一此两之核对布每该同发分])类(?![型别似]).{0,10}/)?.[0]}`);
    assert.ok(!text.split("\n").some((l) => /^- 出身:/.test(l) && l.includes("分身")), `${name}: 出身行 (clone) 不说「分身」`);
  }
  assert.ok(classed.includes("**`corps`** 的分身") && classed.includes("## 本领主公告"), "领主分身: 「领主 X 的分身」+「本领主公告」");
  assert.ok(cloned.includes("的克隆") && inherited.includes("的克隆"), "克隆的出身行写「克隆」");
  assert.ok(roster.includes("领主 corps") && roster.includes("克隆 "), "名册行: 「领主 X」「克隆 …」");
  assert.ok(!rosterWithout.includes("领主 ") && !roster.includes("分身"), "没有领主的成员不画「领主」; 名册的 clones 不叫「分身」");
}

// 术语 (0.2.3): 「管家」→ 领主 (绑定一块领地的主人)。宪章各种渲染与名册不再出现「管家」; 领主章写出「领地」定义。
{
  const sib = { name: "peer", address: "peer", description: "同群成员", cwd: "/workspace" };
  const row = (over: Partial<RosterRow>): RosterRow => ({ name: "corps-1", address: "corps-1", busy: false, alive: true, self: false, lastActivity: 0, summary: "", clones: [], ...over } as RosterRow);
  const classed = renderCharter({ ...base, classOf: { name: "corps", role: "steward", workspace: "/workspace" }, bulletins: ["- [12:00] corps-2: 注意 X"], steward: true, lead: true });
  const all: Record<string, string> = {
    plain: charter,
    classed,
    host: renderCharter({ ...base, steward: true }),
    lead: renderCharter({ ...base, lead: true }),
    cloned: renderCharter({ ...base, parent: sib, forkOf: sib, inherited: true, siblings: [sib] }),
    ultra: renderCharter({ ...base, tier: "ultra" }),
    leadPlaybook: renderLeadPlaybook().join("\n"),
    roster: renderRoster([row({ className: "corps" })], Date.now()),
  };
  // 例外: 「记忆管家」(daemon/memory-steward.ts 整理记忆的后台角色) 不是领地主人, 若出现则不算术语残留
  for (const [name, text] of Object.entries(all)) {
    assert.ok(!text.replaceAll("记忆管家", "").includes("管家"), `${name}: 不再出现作术语的「管家」`);
  }
  assert.ok(classed.includes("领主是绑定一块领地 (项目目录) 的主人") && classed.includes("领地 `/workspace`"), "领主章写出「领地」定义");
  assert.ok(all.roster!.includes("领主 corps"), "名册行写「领主 X」");
}

console.log("Charter structure and conditional guidance passed");
