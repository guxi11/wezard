// wizard 的品牌 emoji 按档位取 (shared/brand-ids.ts 的 tierEmoji) + 读侧认「五个新 emoji + 旧 🧙」。
// 覆盖: ① tier → emoji 映射与回落 ② SIGIL_SRC 按序列整体匹配 (🧑‍✈️ 是 ZWJ 序列) ③ 回复头 / 点名 / 提及的解析
// ④ 写侧: 进 IM 的头一律是 `🫡 name：` (BRAND_EMOJI, 与档位无关) + 旧头 / 🫡 头都能解析剥离 + 🫡 只写在 brand-ids.ts ⑤ 浏览器端 WZ.tierEmoji 与 shared 同源。
// emoji 字面量故意写在测试里: 这里就是要钉住线上形态。
// 运行: npx tsx tests/tier-emoji.test.ts
import assert from "node:assert/strict";
import vm from "node:vm";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { BRAND_EMOJI, DEFAULT_TIER, SIGIL_SRC, TIER_EMOJI, tierEmoji } from "../shared/brand-ids.js";
import { chatScript, renderChatPage } from "../shared/chat-render.js";
import {
  allNames, bindTagLinker, chatHead, createdAck, linkTags, nameTokenRe, parseTagHeader, rawTagHeader, stripSigil, tagBadge, tagHead, unlinkTags, withLinkedTagHeader, withTagHeader,
} from "../shared/session-label.js";

const ULTRA = "\u{1F934}";                          // 🤴
const HARD = "\u{1F9D1}\u200D\u2708\uFE0F";         // 🧑‍✈️ (ZWJ 序列, 带 VS16)
const STANDARD = "\u{1F46E}";                       // 👮
const LIGHT = "\u{1F920}";                          // 🤠
const MINI = "\u{1F477}";                           // 👷
const LEGACY = "\u{1F9D9}";                         // 🧙 (旧版单体)
const LEGACY_FULL = "\u{1F9D9}\u200D\u2642\uFE0F";  // 🧙‍♂️ (更旧的 man-mage 全序列)
const NEW5 = [ULTRA, HARD, STANDARD, LIGHT, MINI];
const BRAND = "\u{1FAE1}";                          // 🫡 corps 品牌 emoji: 进 IM 的回复头, 所有成员同一个
assert.equal(BRAND_EMOJI, BRAND, "BRAND_EMOJI 就是 🫡");
assert.ok(!NEW5.includes(BRAND), "🫡 不是任何档位的 emoji (档位只在 rolepage)");

// ── ① 映射与回落 ───────────────────────────────────────────────────
assert.deepEqual(
  { ultra: tierEmoji("ultra"), hard: tierEmoji("hard"), standard: tierEmoji("standard"), light: tierEmoji("light"), mini: tierEmoji("mini") },
  { ultra: ULTRA, hard: HARD, standard: STANDARD, light: LIGHT, mini: MINI },
  "五档最终 emoji",
);
assert.equal(new Set(NEW5).size, 5, "五个互不相同");
assert.equal(DEFAULT_TIER, "standard");
for (const t of [undefined, "", "unknown", "Ultra", "ultra=opus", "constructor", "__proto__", "toString", "hasOwnProperty"]) {
  assert.equal(tierEmoji(t), STANDARD, `未知档位 ${JSON.stringify(t)} 回落 standard 的 👮`);
}
assert.equal(tierEmoji(), STANDARD, "无参 = 人 / 系统 / 老记录的回落");
assert.deepEqual(Object.keys(TIER_EMOJI).sort(), ["hard", "light", "mini", "standard", "ultra"]);
assert.ok(NEW5.every((e) => !/[\u{1F396}\u{1FAE1}\u{1F482}]/u.test(e)), "上一版草案的 🎖️ 🫡 💂 不在档位表里 (🫡 现在是品牌 emoji, 另算)");

// ── ② SIGIL_SRC: 按序列整体认 ──────────────────────────────────────
for (const flags of ["u", ""]) { // 仓里不少正则不带 u 旗标: 代理对写法两种模式都认
  const only = new RegExp(`^${SIGIL_SRC}$`, flags);
  for (const e of [...NEW5, BRAND, LEGACY, LEGACY_FULL]) assert.ok(only.test(e), `/${flags}/ 认 ${JSON.stringify(e)}`);
  assert.ok(only.test(`${BRAND}\uFE0F`), "🫡 后跟 VS16 也认");
  assert.ok(only.test("\u{1F9D1}‍✈"), "🧑‍✈ 缺 VS16 也认");
  assert.ok(only.test(`${STANDARD}️`), "单码点后跟 VS16 也认");
  for (const bad of ["\u{1F9D1}", "✈️", "\u{1F396}️", "\u{1F482}", "\u{1F464}", "x"]) assert.ok(!only.test(bad), `/${flags}/ 不认 ${JSON.stringify(bad)}`);
}
assert.equal(new RegExp(SIGIL_SRC, "u").exec(`${HARD} x`)![0], HARD, "🧑‍✈️ 整体吃掉, 不会只吃 🧑");

// ── ③ 解析 ────────────────────────────────────────────────────────
const url = "https://own.test/base/role?id=t&role=user%3Aadmin%23worker";
for (const e of [...NEW5, BRAND, LEGACY, LEGACY_FULL]) {
  const label = JSON.stringify(e);
  assert.deepEqual(parseTagHeader(`${e} worker： 干完了`), { fromBot: true, tag: "worker", body: "干完了" }, `回复头 ${label}`);
  assert.deepEqual(parseTagHeader(`${e} worker: 半角冒号`), { fromBot: true, tag: "worker", body: "半角冒号" }, `半角冒号 ${label}`);
  assert.deepEqual(parseTagHeader(`[${e} worker](${url})： 链接头`), { fromBot: true, tag: "worker", body: "链接头" }, `链接头 ${label}`);
  assert.equal(parseTagHeader(`${e} worker： 2/5 分片`).tag, "worker");
  const raw = rawTagHeader(`${e} worker： [${e} peer](${url}) 正文`);
  assert.equal(raw?.tag, "worker", `rawTagHeader ${label}`);
  assert.equal(raw?.body, "正文", `对象 (peer) 也认 ${label}`);
  assert.equal(stripSigil(`${e} worker`), "worker", `stripSigil ${label}`);
  assert.equal(stripSigil(`@${e}worker`), "worker", `stripSigil 无空格 ${label}`);
  assert.deepEqual(allNames(`${e} worker 看下, 还有 .other`), ["worker", "other"], `点名 ${label}`);
  assert.equal(nameTokenRe().exec(`请 ${e} worker：干活`)?.[2], "worker", `行内点名 + 全角冒号 ${label}`);
  assert.equal(unlinkTags(`见 [${e} worker](${url}) 的回复`), `见 ${e} worker 的回复`, `unlink 保留记号 ${label}`);
}
assert.equal(parseTagHeader("🎖️ worker： x").fromBot, false, "上一版草案的 🎖️ 本分支没发布过, 不认");
assert.deepEqual(parseTagHeader("🫡 worker： x"), { fromBot: true, tag: "worker", body: "x" }, "🫡 是现行回复头");
assert.equal(parseTagHeader("💂 worker： x").fromBot, false, "💂 不认");
assert.equal(parseTagHeader("🧑 worker： x").fromBot, false, "拆开的 🧑 不是记号");
assert.equal(parseTagHeader("今天 worker： x").fromBot, false, "普通文字不是头");

// ── ④ 写侧: 回复头 / 徽标 / created 一律 🫡, 与档位无关 ───────────────────
const tiers: Record<string, string | undefined> = { "chat:a#u": "ultra", "chat:a#h": "hard", "chat:a#s": "standard", "chat:a#l": "light", "chat:a#m": "mini", "chat:a#x": "custom-tier", "chat:a#n": undefined };
const names: Record<string, string> = { "chat:a#u": "uu", "chat:a#h": "hh", "chat:a#s": "ss", "chat:a#l": "ll", "chat:a#m": "mm", "chat:a#x": "xx", "chat:a#n": "nn" };
const urlOf = (t: string): string => `https://own.test/base/role?id=t&role=${encodeURIComponent(t)}`;
bindTagLinker({
  urlOf,
  targetOfUrl: () => undefined,
  resolve: (name) => Object.keys(names).find((k) => names[k] === name),
  nameOf: (t) => names[t] ?? "",
  tierOf: (t) => tiers[t],
});
const tierEmojis = new RegExp(`(?:${NEW5.map((e) => e.replace(/\uFE0F/g, "")).join("|")})`, "u");
for (const [t, n] of Object.entries(names)) {
  assert.equal(tagHead(t), `${BRAND} ${n}`, `tagHead ${t} 与档位无关`);
  assert.equal(tagBadge(t), `${BRAND} ${n} `, `tagBadge ${t}`);
  assert.equal(chatHead(t, undefined), `${BRAND} ${n}：`, `裸头 ${t}`);
  assert.equal(chatHead(t, urlOf(t)), `[${BRAND} ${n}](${urlOf(t)})：`, `链接头 ${t}`);
  assert.equal(withTagHeader(t, "hi", "2/3").startsWith(`[${BRAND} ${n}](${urlOf(t)})： 2/3 hi`), true, `分片头 ${t}`);
  assert.equal(createdAck(t), `${BRAND} ${n} created`, `created ${t}`);
  for (const out of [tagHead(t), tagBadge(t), chatHead(t, undefined), chatHead(t, urlOf(t)), withTagHeader(t, "hi"), createdAck(t)])
    assert.ok(!tierEmojis.test(out), `进 IM 的头不带档位 emoji: ${out}`);
  // 写出去的头自己必须读得回来 (气泡引用 / 去重靠它)
  const back = parseTagHeader(withTagHeader(t, "答复正文"));
  assert.equal(back.fromBot, true, `写读往返 ${t}`);
  assert.equal(back.tag, n, `写读往返名字 ${t}`);
  assert.equal(back.body, "答复正文", `写读往返正文 ${t}`);
}
// 公开 peer 轮: 对象也是 🫡
assert.equal(
  withLinkedTagHeader("chat:a#u", "x", undefined, undefined, "chat:a#m").startsWith(`${BRAND} uu： [${BRAND} mm](${urlOf("chat:a#m")})`),
  true,
  "头里自己和对象都是 🫡",
);
assert.equal(parseTagHeader(withLinkedTagHeader("chat:a#u", "x", undefined, undefined, "chat:a#m")).body, "x", "带对象的头也剥得干净");
assert.equal(createdAck(undefined), `${BRAND} created`, "名字拿不到只剩 🫡 created");
assert.equal(tagHead(undefined), "", "没有 target 不写头");
// 旧头 (档位 emoji / 🧙 / `.name:`) 绑了 linker 之后照样认 —— 存量 transcript / 账本 / 引用气泡
for (const e of [...NEW5, LEGACY, LEGACY_FULL]) {
  assert.deepEqual(parseTagHeader(`${e} hh： 旧头`), { fromBot: true, tag: "hh", body: "旧头" }, `旧头 ${JSON.stringify(e)}`);
  assert.equal(parseTagHeader(`[${e} hh](${urlOf("chat:a#h")})： 旧链接头`).body, "旧链接头");
}
assert.equal(parseTagHeader(".hh: 旧点头").fromBot, true, "旧 `.name:` 头仍认");
// 读侧没有「无前缀头」: 人话 `张三：xxx` / `hh：xxx` 不被当 bot 气泡头剥掉
for (const prose of ["张三：你好", "hh：干活", "结论：hh 已完成"]) {
  assert.deepEqual(parseTagHeader(prose), { fromBot: false, tag: "", body: prose }, `人话不是头: ${prose}`);
}
assert.equal(
  linkTags("chat:a#u", `${HARD} hh 看下`).includes(`[${HARD} hh](${urlOf("chat:a#h")})`),
  true,
  "正文里任一档位 emoji + 名字的提及也挂链接",
);
assert.equal(linkTags("chat:a#u", `${BRAND} hh 看下`).includes(`[${BRAND} hh](${urlOf("chat:a#h")})`), true, "🫡 + 名字的提及也挂链接");
// 🫡 只许写在 brand-ids.ts: 源码 (daemon / shared / mcp / web / cli / hooks / scripts) 里没有别的字面量 (含 \u{1FAE1} 写法)
{
  const root = join(import.meta.dirname, "..");
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) { if (name !== "node_modules") walk(full); continue; }
      if (!/\.(ts|js|mjs|sh|json)$/.test(name) || full.endsWith(join("shared", "brand-ids.ts"))) continue;
      const text = readFileSync(full, "utf8");
      if (text.includes(BRAND) || /\\u\{1FAE1\}/i.test(text)) hits.push(full.slice(root.length + 1));
    }
  };
  for (const d of ["daemon", "shared", "mcp", "web", "cli", "hooks", "scripts"]) walk(join(root, d));
  assert.deepEqual(hits, [], "🫡 字面量只在 shared/brand-ids.ts");
}

// ── ⑤ 浏览器端同源 ────────────────────────────────────────────────
const script = chatScript().body;
const kit = script.slice(0, script.indexOf("})();\n") + "})();\n".length); // 注入的 KIT, chat.js 本体在它后面
const sandbox: Record<string, unknown> = {};
vm.runInNewContext(`${kit}\nthis.WZ = WZ;`, sandbox);
const WZ = sandbox.WZ as { tierEmoji: (t?: string) => string; said: (m: string) => string };
for (const t of [...Object.keys(TIER_EMOJI), undefined, "", "unknown", "constructor", "__proto__"]) {
  assert.equal(WZ.tierEmoji(t), tierEmoji(t), `浏览器 WZ.tierEmoji(${JSON.stringify(t)}) 与 shared 一致`);
}
assert.equal(WZ.tierEmoji(), STANDARD);
assert.equal(WZ.said("x"), "x：", "原有的发言头原子仍在");
assert.ok(!/[\u{1F9D9}]/u.test(script), "chat.js 里不再有写死的旧 🧙");
const page = renderChatPage();
assert.ok(page.includes(`<title>${STANDARD} 对话现场</title>`), "页签标题带 standard 的 emoji");
assert.ok(page.includes('rel="icon"') && page.includes(encodeURIComponent(STANDARD)), "静态 favicon 是同一个 emoji");

console.log("tier-emoji.test: ok");
