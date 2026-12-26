// wizard 的品牌 emoji 按档位取 (shared/brand-ids.ts 的 tierEmoji) + 读侧认「五个新 emoji + 旧 🧙」。
// 覆盖: ① tier → emoji 映射与回落 ② SIGIL_SRC 按序列整体匹配 (🧑‍✈️ 是 ZWJ 序列) ③ 回复头 / 点名 / 提及的解析
// ④ 写侧不带 emoji (进 IM 的头 / 徽标 / created) + 读侧新旧头都认、人话不误剥 ⑤ 浏览器端 WZ.tierEmoji 与 shared 同源。
// (档位 emoji 只给 rolepage 展示用; 旧回复头的读侧解析是本测试的 ③ 与 ④ 后半。)
// emoji 字面量故意写在测试里: 这里就是要钉住线上形态。
// 运行: npx tsx tests/tier-emoji.test.ts
import assert from "node:assert/strict";
import vm from "node:vm";
import { DEFAULT_TIER, SIGIL_SRC, TIER_EMOJI, tierEmoji } from "../shared/brand-ids.js";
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
assert.ok(NEW5.every((e) => !/[\u{1F396}\u{1FAE1}\u{1F482}]/u.test(e)), "上一版草案的 🎖️ 🫡 💂 不在表里");

// ── ② SIGIL_SRC: 按序列整体认 ──────────────────────────────────────
for (const flags of ["u", ""]) { // 仓里不少正则不带 u 旗标: 代理对写法两种模式都认
  const only = new RegExp(`^${SIGIL_SRC}$`, flags);
  for (const e of [...NEW5, LEGACY, LEGACY_FULL]) assert.ok(only.test(e), `/${flags}/ 认 ${JSON.stringify(e)}`);
  assert.ok(only.test("\u{1F9D1}‍✈"), "🧑‍✈ 缺 VS16 也认");
  assert.ok(only.test(`${STANDARD}️`), "单码点后跟 VS16 也认");
  for (const bad of ["\u{1F9D1}", "✈️", "\u{1F396}️", "\u{1FAE1}", "\u{1F482}", "\u{1F464}", "x"]) assert.ok(!only.test(bad), `/${flags}/ 不认 ${JSON.stringify(bad)}`);
}
assert.equal(new RegExp(SIGIL_SRC, "u").exec(`${HARD} x`)![0], HARD, "🧑‍✈️ 整体吃掉, 不会只吃 🧑");

// ── ③ 解析 ────────────────────────────────────────────────────────
const url = "https://own.test/base/role?id=t&role=user%3Aadmin%23worker";
for (const e of [...NEW5, LEGACY, LEGACY_FULL]) {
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
assert.equal(parseTagHeader("🫡 worker： x").fromBot, false, "🫡 不认");
assert.equal(parseTagHeader("💂 worker： x").fromBot, false, "💂 不认");
assert.equal(parseTagHeader("🧑 worker： x").fromBot, false, "拆开的 🧑 不是记号");
assert.equal(parseTagHeader("今天 worker： x").fromBot, false, "普通文字不是头");

// ── ④ 写侧: 进 IM 的头一律不带 emoji; 读侧新旧头都认 ───────────────────
const names: Record<string, string> = { "chat:a#u": "uu", "chat:a#h": "hh", "chat:a#s": "ss", "chat:a#l": "ll", "chat:a#m": "mm", "chat:a#x": "xx", "chat:a#n": "nn" };
const tiers: Record<string, string | undefined> = { "chat:a#u": "ultra", "chat:a#h": "hard", "chat:a#s": "standard", "chat:a#l": "light", "chat:a#m": "mini", "chat:a#x": "custom-tier", "chat:a#n": undefined };
const urlOf = (t: string): string => `https://own.test/base/role?id=t&role=${encodeURIComponent(t)}`;
bindTagLinker({
  urlOf,
  // 本 daemon 发的链接: role= 反解回 target (别人家的 / 编的链接认不出)
  targetOfUrl: (u) => { const t = decodeURIComponent(/[?&]role=([^&]*)/.exec(u)?.[1] ?? ""); return u.startsWith("https://own.test/") && names[t] ? t : undefined; },
  resolve: (name) => Object.keys(names).find((k) => names[k] === name),
  nameOf: (t) => names[t] ?? "",
  tierOf: (t) => tiers[t],
  known: (n) => Object.values(names).includes(n),
});
const hasEmoji = (text: string): boolean => new RegExp(SIGIL_SRC, "u").test(text);
for (const [t, n] of Object.entries(names)) {
  assert.equal(tagHead(t), n, `tagHead ${t} 是裸名`);
  assert.equal(tagBadge(t), `${n} · `, `tagBadge ${t}`);
  assert.equal(chatHead(t, undefined), `${n}：`, `裸头 ${t}`);
  assert.equal(chatHead(t, urlOf(t)), `[${n}](${urlOf(t)})：`, `链接头 ${t}`);
  assert.equal(withTagHeader(t, "hi", "2/3").startsWith(`[${n}](${urlOf(t)})： 2/3 hi`), true, `分片头 ${t}`);
  assert.equal(createdAck(t), `${n} created`, `created ${t}`);
  for (const out of [tagHead(t), tagBadge(t), chatHead(t, undefined), chatHead(t, urlOf(t)), withTagHeader(t, "hi"), createdAck(t)])
    assert.ok(!hasEmoji(out), `写侧不带任何档位 emoji: ${out}`);
  // 写出去的头自己必须读得回来 (气泡引用 / 去重靠它)
  const bubble = withTagHeader(t, "答复正文");
  const back = parseTagHeader(bubble);
  assert.equal(back.fromBot, true, `写读往返 ${t}`);
  assert.equal(back.tag, n, `写读往返名字 ${t}`);
  assert.equal(back.body, "答复正文", `写读往返正文 ${t}`);
  const bare = parseTagHeader(chatHead(t, undefined) + " 裸头正文");
  assert.deepEqual(bare, { fromBot: true, tag: n, body: "裸头正文" }, `裸头写读往返 ${t}`);
}
// 公开 peer 轮: 对象也是裸名链接
assert.equal(
  withLinkedTagHeader("chat:a#u", "x", undefined, undefined, "chat:a#m").startsWith(`uu： [mm](${urlOf("chat:a#m")})`),
  true,
  "头里自己和对象都是裸名",
);
assert.equal(parseTagHeader(withLinkedTagHeader("chat:a#u", "x", undefined, undefined, "chat:a#m")).body, "x", "带对象的头也剥得干净");
assert.equal(createdAck(undefined), "created", "名字拿不到只剩 created");
assert.equal(tagHead(undefined), "", "没有 target 不写头");
// 绑了 linker 之后旧头照样认 (存量气泡 / 引用 / 账本)
for (const e of [...NEW5, LEGACY, LEGACY_FULL]) {
  assert.deepEqual(parseTagHeader(`${e} hh： 旧头`), { fromBot: true, tag: "hh", body: "旧头" }, `旧头 ${JSON.stringify(e)} 绑 linker 后仍认`);
  assert.equal(parseTagHeader(`[${e} hh](${urlOf("chat:a#h")})： 旧链接头`).body, "旧链接头");
}
assert.deepEqual(parseTagHeader("hh: 旧半角点头"), { fromBot: false, tag: "", body: "hh: 旧半角点头" }, "裸名 + 半角冒号不是头");
assert.equal(parseTagHeader(".hh: 旧点头").fromBot, true, "旧 `.name:` 头仍认");
// 新头的歧义面: 人话「张三：xxx」/ 未知名字 / 编的链接 / 半角冒号都不算头, 也不被剥
for (const prose of ["张三：你好", "zz：不在名册", "hh: 半角冒号像人话", "结论：hh 已完成", `[hh](https://evil.test/x?role=chat%3Aa%23h)：伪造链接`, "hh 说：x"]) {
  assert.deepEqual(parseTagHeader(prose), { fromBot: false, tag: "", body: prose }, `人话不被误认成头: ${prose}`);
  assert.equal(rawTagHeader(prose), undefined, `rawTagHeader 不剥: ${prose}`);
}
// 路由 (人话行首点名) 仍要 `.name` 或旧记号, 裸 `name：` 不算点名
assert.equal(nameTokenRe().exec("hh：干活"), null, "裸 name： 不是点名 (路由只认 .name / 记号)");
assert.equal(nameTokenRe().exec(".hh 干活")?.[2], "hh");
assert.equal(
  linkTags("chat:a#u", `${HARD} hh 看下`).includes(`[${HARD} hh](${urlOf("chat:a#h")})`),
  true,
  "正文里任一档位 emoji + 名字的提及也挂链接",
);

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
