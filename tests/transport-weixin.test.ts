// 微信传输适配器 (daemon/transport/weixin): 全程假 Weixin, 不联网。
//   1. 契约 runTransportContract (cards:"menu")
//   2. 寻址与 room-kind 一致
//   3. 入站归一化 (WxInbound → HumanLine; ReplyHandle JSON 往返)
//   4. 菜单降级发卡 → 回数字 → CardAction (按钮 / 投票 / 短码 / 歧义 / 越界 / 已了结 / TTL / 改卡回执)
//   5. 出站: md → 纯文本 · 引用 · 分块 · 附件 · 占位 = typing · 下载
// 运行: npx tsx tests/transport-weixin.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { kindOf, transportOfRoomId } from "../shared/room-kind.js";
import { capsProblems, type Card, type CardAction, type HumanLine, type InboundSink, type Transport } from "../shared/transport.js";
import type { Weixin, WxInbound } from "../daemon/weixin.js";
import { humanLineOf, isEmptyInbound } from "../daemon/transport/weixin/inbound.js";
import { WEIXIN_CAPS, createWeixinTransport } from "../daemon/transport/weixin/transport.js";
import { runTransportContract, type ContractRig } from "./support/transport-contract.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const log = pino({ level: "silent" });
const CHAT = "wx_abc123";
const ROOM = `chat:${CHAT}`;

// ── 假 Weixin: 只实现适配器碰到的那几个口 ──
interface FakeWx {
  wx: Weixin;
  out: Array<{ chat: string; text: string; card: boolean }>;
  typing: boolean[];
  media: Array<{ chat: string; path: string; kind: string; name: string }>;
  started: number;
  stopped: number;
  broken: boolean;
  mediaFail?: string;
  deliver(m: Partial<WxInbound>): void;
}
const fakeWx = (): FakeWx => {
  let inbound: ((m: WxInbound) => void) | undefined;
  let n = 0;
  const f: FakeWx = {
    out: [], typing: [], media: [], started: 0, stopped: 0, broken: false,
    deliver: (m) => inbound?.({ chatId: CHAT, msgId: `wx${++n}`, at: 1_700_000_000_000 + n, text: "", images: [], files: [], ...m }),
    wx: {
      owns: (c) => c === CHAT,
      live: (c) => c === CHAT,
      list: () => [{ chatId: CHAT }] as never,
      send: (chat, text, o) => {
        if (f.broken) { f.broken = false; throw new Error("ilink down"); }
        f.out.push({ chat, text, card: !!o?.card });
      },
      typing: (_c, on) => { f.typing.push(on); },
      download: async (ref) => {
        if (ref === "wxcdn:bad") throw new Error("wxcdn download failed: 404");
        return { buffer: Buffer.from("PNGDATA"), filename: "../a b.png" };
      },
      sendMedia: async (chat, m) => (f.mediaFail ? { ok: false, reason: f.mediaFail } : (f.media.push({ chat, ...m }), { ok: true })),
      onInbound: (fn) => { inbound = fn; },
      start: () => { f.started++; },
      stop: async () => { f.stopped++; },
    } as unknown as Weixin,
  };
  return f;
};

const BUTTONS: Card = {
  id: "t1", title: "放行吗", subtitle: "rm -rf /tmp/x",
  links: [{ label: "详情", url: "https://x.test/?id=SECRET" }],
  buttons: [{ key: "t1|deny", label: "❌ 拒绝" }, { key: "t1|allow", label: "✅ 放行" }],
};
const VOTE = (id: string): Card => ({
  id, title: "选哪个", choice: { name: "q", multi: true, options: [{ id: "a", label: "甲" }, { id: "b", label: "乙" }, { id: "c", label: "丙" }], submit: { key: `submit|${id}`, label: "提交" } },
});

const harness = (over: { pending?: (id: string) => boolean; now?: () => number } = {}) => {
  const fx = fakeWx();
  const lines: HumanLine[] = [];
  const actions: CardAction[] = [];
  const t = createWeixinTransport({ wx: fx.wx, log, inboxDir: mkdtempSync(join(tmpdir(), "wx-t-")), ...over });
  const sink: InboundSink = { message: (l) => { lines.push(l); }, action: (a) => { actions.push(a); }, lifecycle: () => undefined };
  return { fx, t, lines, actions, sink, addr: t.addrOf(ROOM)! };
};

// ── 1. 契约 ──────────────────────────────────────────────────────────
await runTransportContract("weixin", () => {
  const fx = fakeWx();
  const transport = createWeixinTransport({ wx: fx.wx, log, inboxDir: mkdtempSync(join(tmpdir(), "wx-t-")) });
  const rig: ContractRig = {
    transport,
    rooms: { group: ROOM },
    foreign: ["chat:wrABCDEF", "user:zhangsan", "topic:T1/P1", "feishu:chat:oc_1", "chat:wx_nobody"],
    badRef: { kind: "file", ref: "wxcdn:bad" },
    emitMessage: async (over) => { fx.deliver({ text: over?.text ?? "hi" }); },
    emitClick: async () => { throw new Error("menu 传输没有点击"); },
    outboxView: () => fx.out.map((o) => ({ kind: "text" as const, text: o.text })),
    breakSend: () => { fx.broken = true; },
  };
  return rig;
});
assert.deepEqual(capsProblems(WEIXIN_CAPS), []);
assert.equal(WEIXIN_CAPS.cards, "menu");
ok("caps 自洽");

// ── 2. 寻址 ──────────────────────────────────────────────────────────
{
  const { t } = harness();
  assert.deepEqual(t.addrOf(ROOM), { kind: "group", chat: CHAT });
  assert.equal(t.roomOf({ kind: "group", chat: CHAT }), ROOM);
  assert.equal(transportOfRoomId(ROOM), "weixin");
  assert.equal(kindOf(ROOM), "group");
  for (const bad of ["chat:wx_", "chat:wrX", "wx_abc", "dm:a|b", "feishu:chat:x"]) assert.equal(t.addrOf(bad), undefined, bad);
  assert.equal(t.owns("chat:wx_nobody"), false, "没绑定的 wx_ 号不认领");
  assert.equal(t.reachable(ROOM), true);
  assert.equal(t.reachable("chat:wx_nobody"), false);
  ok("room id 沿用 chat:wx_… / 与 room-kind 一致 / 未绑定不认领");
}

// ── 3. 入站归一化 ────────────────────────────────────────────────────
{
  const base: WxInbound = { chatId: CHAT, msgId: "wx9", at: 1_700_000_000_123, text: "你好", images: [], files: [] };
  const l = humanLineOf(base);
  assert.deepEqual(
    { ...l, handle: undefined },
    { transport: "weixin", addr: { kind: "group", chat: CHAT }, isDm: false, sender: { id: CHAT }, msgId: "wx9", at: 1_700_000_000_123, text: "你好", files: [], mentionsBot: true, mentionsOthers: [], handle: undefined },
  );
  assert.deepEqual(JSON.parse(JSON.stringify(l.handle)), l.handle, "ReplyHandle JSON 往返");
  const rich = humanLineOf({ ...base, images: ["wxcdn:i1"], files: [{ ref: "wxcdn:f1", name: "a.pdf", kind: "file" }, { ref: "wxcdn:v1", name: "video.mp4", kind: "video" }], quote: "被引的话" });
  assert.deepEqual(rich.files, [{ kind: "file", ref: "wxcdn:f1", name: "a.pdf" }, { kind: "video", ref: "wxcdn:v1", name: "video.mp4" }, { kind: "image", ref: "wxcdn:i1" }]);
  assert.deepEqual(rich.replyTo, { text: "被引的话" });
  assert.equal("replyTo" in l, false, "无引用不带 replyTo");
  assert.equal(isEmptyInbound({ ...base, text: "" }), true);
  assert.equal(isEmptyInbound({ ...base, text: "", images: ["wxcdn:i"] }), false);
  ok("WxInbound → HumanLine (文本 / 图片 / 文件 / 引用 / handle)");

  const h = harness();
  await h.t.start(h.sink);
  h.fx.deliver({ text: "" }); // 空入站不转
  h.fx.deliver({ text: "hello", quote: "q" });
  assert.equal(h.lines.length, 1);
  assert.equal(h.lines[0]!.replyTo?.text, "q");
  assert.equal(h.fx.started, 1, "start 起 wx");
  await h.t.stop();
  assert.equal(h.fx.stopped, 1);
  ok("空入站丢弃 / start·stop 托管 wx");
}

// ── 4. 菜单降级发卡 → 回数字 → CardAction ───────────────────────────
{
  const h = harness();
  await h.t.start(h.sink);
  const r = await h.t.sendCard(h.addr, BUTTONS);
  assert.equal(r.ok, true);
  const wire = h.fx.out.at(-1)!;
  assert.equal(wire.card, true);
  assert.match(wire.text, /放行吗/);
  assert.match(wire.text, /【1】❌ 拒绝 {2}【2】✅ 放行/);
  assert.match(wire.text, /回数字作答 · 短码 [a-z0-9]{3}/);
  assert.ok(!wire.text.includes("SECRET") && !wire.text.includes("https://"), "链接剥成文字, 票据 URL 不进微信");
  const code = /短码 ([a-z0-9]{3})/.exec(wire.text)![1]!;

  h.fx.deliver({ text: "2" });
  assert.equal(h.lines.length, 0, "数字回复被吞, 不当人话转发");
  assert.equal(h.actions.length, 1);
  const a = h.actions[0]!;
  assert.deepEqual({ ...a, handle: undefined }, { transport: "weixin", card: "t1", key: "t1|allow", selections: [], actor: CHAT, at: a.at, addr: { kind: "group", chat: CHAT }, handle: undefined });
  assert.equal(await h.t.updateCard(a, { ...BUTTONS, buttons: [{ key: "noop:t1", label: "✅ 已放行", inert: true }] }), true);
  assert.equal(h.fx.out.at(-1)!.text, `${code} → ✅ 已放行`, "改卡 = 一行带短码的回执");
  h.fx.deliver({ text: "1" });
  assert.equal(h.actions.length, 1, "回执后这张卡已摘, 再回 1 当普通话");
  assert.equal(h.lines.length, 1);
  ok("按钮卡: 发卡 → 回数字 → CardAction → 改卡回执 → 已摘");

  // 投票卡 (多选): 提交即摘; 越界提示且吞掉; 单选多填
  const v = harness();
  await v.t.start(v.sink);
  await v.t.sendCard(v.addr, VOTE("v1"));
  v.fx.deliver({ text: "9" });
  assert.equal(v.actions.length, 0);
  assert.equal(v.lines.length, 0, "越界回复吞掉, 只提示");
  assert.match(v.fx.out.at(-1)!.text, /选项不对.*可多个/);
  v.fx.deliver({ text: "1 3" });
  assert.deepEqual(v.actions[0]!.selections, [{ question: "q", ids: ["a", "c"] }]);
  assert.equal(v.actions[0]!.key, "submit|v1");
  // 被 approvers 闸拒 (sink.action 之后没有 updateCard, 卡保持原样) → 短码还在, 再回编号仍算答卡
  v.fx.deliver({ text: "2" });
  assert.equal(v.actions.length, 2, "未被 updateCard 摘掉的投票卡, 再回编号仍算答卡");
  assert.equal(v.lines.length, 0, "不当普通消息转发");
  assert.equal(await v.t.updateCard(v.actions[1]!, { id: "v1", title: "已提交" }), true);
  v.fx.deliver({ text: "1" });
  assert.equal(v.actions.length, 2, "改卡回执摘掉之后这张卡已了结");
  assert.equal(v.lines.length, 1);
  ok("投票卡: 多选 selections / 越界提示 / 被拒后仍算答卡 / 改卡回执才摘");

  // 多张待答: 不带短码不吞 (提示一次), 带短码精确命中
  const m = harness();
  await m.t.start(m.sink);
  await m.t.sendCard(m.addr, BUTTONS);
  await m.t.sendCard(m.addr, VOTE("v2"));
  const codes = m.fx.out.map((o) => /短码 ([a-z0-9]{3})/.exec(o.text)?.[1]).filter(Boolean) as string[];
  assert.equal(new Set(codes).size, 2, "两张卡短码不同");
  m.fx.deliver({ text: "1" });
  assert.equal(m.actions.length, 0);
  assert.equal(m.lines.length, 1, "歧义回复照常转给 wizard");
  assert.match(m.fx.out.at(-1)!.text, /2 张待答卡/);
  m.fx.deliver({ text: `${codes[0]} 2` });
  assert.equal(m.actions[0]!.card, "t1");
  m.fx.deliver({ text: "zzz 1" });
  assert.equal(m.actions.length, 1, "短码对不上不吞");
  assert.equal(m.lines.length, 2);
  ok("多卡并存: 无短码不吞 / 短码命中 / 错码不吞");

  // 同 id 重发沿用短码; 纯展示卡不登记; 带附件的数字不是作答
  const d = harness();
  await d.t.start(d.sink);
  await d.t.sendCard(d.addr, BUTTONS);
  await d.t.sendCard(d.addr, BUTTONS);
  const [c1, c2] = d.fx.out.map((o) => /短码 ([a-z0-9]{3})/.exec(o.text)![1]);
  assert.equal(c1, c2, "同 id 重发沿用旧短码");
  await d.t.sendCard(d.addr, { id: "info", title: "仅展示" });
  d.fx.deliver({ text: "2" });
  assert.equal(d.actions.length, 1, "展示卡不抢单一待答卡");
  d.fx.deliver({ text: "1", images: ["wxcdn:x"] });
  assert.equal(d.actions.length, 1, "带图的 1 是普通消息");
  assert.equal(d.lines.length, 1);
  ok("同 id 重发沿用短码 / 展示卡不登记 / 带附件不当作答");

  // 已了结 (待决表里没了) 与 24h TTL
  const pend = new Set(["t1"]);
  let clock = 1_000_000;
  const p = harness({ pending: (id) => pend.has(id), now: () => clock });
  await p.t.start(p.sink);
  await p.t.sendCard(p.addr, BUTTONS);
  pend.delete("t1"); // CLI 先答了
  p.fx.deliver({ text: "2" });
  assert.equal(p.actions.length, 0, "已了结的卡不再作答");
  assert.equal(p.lines.length, 1);
  await p.t.sendCard(p.addr, { ...BUTTONS, id: "t2" }); // 不在待决表 → 不跟踪, 只看 TTL
  clock += 24 * 3600_000 - 1;
  p.fx.deliver({ text: "2" });
  assert.equal(p.actions.length, 1, "未过 TTL 仍作数");
  await p.t.sendCard(p.addr, { ...BUTTONS, id: "t3" });
  clock += 24 * 3600_000;
  p.fx.deliver({ text: "2" });
  assert.equal(p.actions.length, 1, "过 24h TTL 失效");
  ok("待决表了结 / 24h TTL 语义同 weixin-port");

  assert.equal(await h.t.updateCard({ transport: "weixin", card: "x", addr: { kind: "group", chat: "wx_other" } }, BUTTONS), false, "不认领的地址改卡 = false");
}

// ── 5. 出站 ──────────────────────────────────────────────────────────
{
  const h = harness();
  await h.t.start(h.sink);
  const r = await h.t.send(h.addr, { md: "## 标题\n**粗** [链接](https://a.b/?id=T) ![图](http://i) <font color=\"red\">红</font>", quote: { text: "旧话" } });
  assert.equal(r.ok, true);
  assert.equal(h.fx.out.at(-1)!.text, "> 旧话\n## 标题\n**粗** 链接 图 红", "md → 微信子集 (链接剥字 / 去 font / 引用成 >)");
  const n = h.fx.out.length;
  await h.t.send(h.addr, { md: "   " });
  assert.equal(h.fx.out.length, n, "空文本不发");

  const f = await h.t.send(h.addr, { md: "附上", files: [{ path: "/tmp/a.pdf", kind: "voice", name: "a.pdf", caption: "说明" }] });
  assert.equal(f.ok, true);
  assert.deepEqual(h.fx.media, [{ chat: CHAT, path: "/tmp/a.pdf", kind: "file", name: "a.pdf" }], "voice 当文件发");
  assert.ok(h.fx.out.some((o) => o.text === "说明"), "附件 caption 作文本");
  h.fx.mediaFail = "超限";
  const bad = await h.t.send(h.addr, { md: "x", files: [{ path: "/tmp/b", kind: "file", name: "b" }] });
  assert.deepEqual({ ok: bad.ok, reason: bad.reason, retryable: bad.retryable }, { ok: false, reason: "超限", retryable: false });
  const un = await h.t.send({ kind: "group", chat: "wx_nobody" }, { md: "x" });
  assert.deepEqual({ ok: un.ok, retryable: un.retryable }, { ok: false, retryable: false });
  const th = await h.t.send({ kind: "thread", container: "c", root: "r" }, { md: "x" });
  assert.equal(th.ok, false, "微信没有线程");
  ok("出站: wxMarkdown / 引用 / 空文本 / 附件 (voice→file, caption) / 失败 reason / 未知地址");

  // 占位 = typing
  const p = h.t.placeholder!;
  const handle = (await p.open({ transport: "weixin", data: { chatId: CHAT } }))!;
  assert.deepEqual(handle, { transport: "weixin", data: { chatId: CHAT } });
  assert.deepEqual(h.fx.typing, [true]);
  assert.equal(await p.update!(handle, "进度行"), true, "update = 报成功, 不动 typing / 不发消息 (进度行不进微信)");
  assert.deepEqual(h.fx.typing, [true]);
  assert.equal(await p.update!({ transport: "weixin", data: { chatId: "wx_nobody" } }, "x"), false);
  assert.equal(await p.cover(handle, "**答**"), true);
  assert.deepEqual(h.fx.typing, [true, false], "cover 先关 typing");
  assert.equal(h.fx.out.at(-1)!.text, "**答**");
  await p.close(handle);
  assert.deepEqual(h.fx.typing, [true, false, false]);
  assert.equal(await p.open({ transport: "wecom", data: {} }), undefined, "别家的句柄开不了");
  assert.equal(await p.cover({ transport: "weixin", data: { chatId: "wx_nobody" } }, "x"), false);
  ok("占位 = 正在输入: open 亮 / cover 关并发答复 / close 只关");

  // 下载
  const d = await h.t.download({ kind: "image", ref: "wxcdn:ok" });
  assert.equal(d.ok, true);
  if (d.ok) {
    assert.equal(readFileSync(d.path, "utf8"), "PNGDATA");
    assert.ok(!d.path.includes(".."), "文件名净化");
    rmSync(d.path);
  }
  const nf = await h.t.download({ kind: "image", ref: "https://x/y.png" });
  assert.equal(nf.ok, false, "非 wxcdn: 引用拒绝");
  ok("下载: 落盘 / 文件名净化 / 非 wxcdn 拒绝");
}

console.log("transport-weixin: all passed");
