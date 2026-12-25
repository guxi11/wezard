// Rolepage 的服务端外壳 —— 只剩一张静态 HTML 骨架。
//
// 样式与脚本在 web/chat.css / web/chat.js, 由 /chat/app.css、/chat/app.js 独立提供
// (见 ./chat-http)。页面 shell 常驻不变, 资源按 ETag 缓存; 消息正文由服务端渲染
// (diff / ANSI / 语法高亮只在 shared/detail-render 实现一次)。
//
// 资源 URL 一律用相对路径 —— svr 常挂在反代子路径下 (如 /wc/role), 绝对路径会 404。
// /role 与 /chat 同在根下, 所以两者都能用同一个 `chat/app.js`。
//
// 左栏顶上是**当前 role** 的名片 (身份 + 关系/日程入口), 下面是它的会话列表; 右栏
// 只管一个会话 —— 头上写这个群聊/私聊是什么, 下面是消息。关系与日程都是当前 role
// 的, 所以入口挂在名片上, 视图在右栏里换显。
//
// 用量条 (.usage) 是同一个组件的两个挂载点, 跟着「这本账是谁的」走: wizard 的总账
// 属于整页 (#pg-usage, 横跨两栏的页脚); 人自己不跑轮次, 账属于它点开的那个窗口
// (#ch-usage, 右栏底)。
import { createHash } from "node:crypto";
import { SHARED_CSS, TURN_CSS } from "./detail-render.js";
import { readAsset, type Asset } from "./web-assets.js";
import { SPEAKER_KIT } from "./session-label.js";
import { DEFAULT_TIER, TIER_EMOJI, tierEmoji } from "./brand-ids.js";

/** 拼出来的资源的 ETag = 各片 ETag 之和 —— 任一片变了整体都失效, 缺片记 `-`。 */
const etagOf = (parts: readonly (Asset | undefined)[]): string =>
  `W/"${parts.map((a) => a?.etag.slice(3, -1) ?? "-").join("+")}"`;

/** 编进代码里的那几片样式 (SHARED_CSS / TURN_CSS) 没有文件 mtime: 按内容哈希算它那一片的 ETag ——
 *  只改了它们时 ETag 也得变, 否则浏览器拿 304 一直用旧样式 (改 detail-render 的 CSS 在页面上不生效)。 */
const BUILTIN_CSS: Asset = ((body) => ({ body, type: "text/css", etag: `W/"${createHash("sha1").update(body).digest("hex").slice(0, 12)}"` }))(`${SHARED_CSS}${TURN_CSS}`);

/** /chat/app.css = 代码高亮主题 + 详情页共用样式 + 本视图外壳样式。 */
export const chatStyles = (): Asset => {
  const [theme, own] = ["hljs-github.min.css", "chat.css"].map(readAsset);
  return {
    body: `${theme?.body ?? ""}${BUILTIN_CSS.body}${own?.body ?? ""}`,
    type: "text/css; charset=utf-8",
    etag: etagOf([theme, BUILTIN_CSS, own]),
  };
};

/** /chat/vendor.js = markdown-it + highlight.js, 随包分发。原先走 unpkg: 外网慢的时候
 *  head 里的阻塞脚本能把整页卡上十几秒, 而这两个库本来就不随页面变。 */
export const chatVendor = (): Asset => {
  const parts = ["markdown-it.min.js", "highlight.min.js"].map(readAsset);
  return {
    body: parts.map((a) => a?.body ?? "").join(";\n"),
    type: "text/javascript; charset=utf-8",
    etag: etagOf(parts),
  };
};

/** 发言头的原子 (session-label 的 SPEAKER_KIT) 与档位 emoji (brand-ids 的 tierEmoji) 原样拼成浏览器里的全局 `WZ` ——
 *  rolepage 与群里、room_read 走同一份实现, 不在 chat.js 里另抄一份 (emoji 表 / 回落档位以 JSON 注入, 函数源码就是数据:
 *  toString 即可送达; 测试把这段脚本跑一遍与 shared 的 tierEmoji 逐档比对)。 */
const KIT_FNS: Readonly<Record<string, (...a: never[]) => string>> = { ...SPEAKER_KIT, tierEmoji };
const KIT: Asset = ((body) => ({ body, type: "text/javascript", etag: `W/"${createHash("sha1").update(body).digest("hex").slice(0, 12)}"` }))(
  `var TIER_EMOJI = ${JSON.stringify(TIER_EMOJI)}, DEFAULT_TIER = ${JSON.stringify(DEFAULT_TIER)};\n` +
    `var WZ = (function () {\n${Object.entries(KIT_FNS).map(([k, f]) => `  var ${k} = ${f.toString()};`).join("\n")}\n` +
    `  return { ${Object.keys(KIT_FNS).map((k) => `${k}: ${k}`).join(", ")} };\n})();\n`,
);

export const chatScript = (): Asset => {
  const own = readAsset("chat.js");
  return { body: `${KIT.body}${own?.body ?? ""}`, type: "text/javascript; charset=utf-8", etag: etagOf([KIT, own]) };
};

/** 页签图标 (进了具体 role 后 chat.js 会换成该 role 的头像): standard 的人物 emoji, 与气泡头回落一致。 */
const FAVICON = encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><text x="50" y="50" font-size="86" text-anchor="middle" dominant-baseline="central">${tierEmoji()}</text></svg>`,
);

export const renderChatPage = (): string =>
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${tierEmoji()} 对话现场</title>
<link rel="icon" href="data:image/svg+xml,${FAVICON}">
<link rel="stylesheet" href="chat/app.css">
</head><body>
<div class="app" id="app">
  <aside class="side">
    <header class="rolebar" id="rolebar">
      <div class="who" id="rb-who"></div>
    </header>
    <div class="side-body">
      <nav class="convs" id="convs" aria-label="会话"></nav>
    </div>
  </aside>
  <main class="main">
    <header class="chathead" id="chathead">
      <button class="back" id="tb-back" aria-label="返回会话列表"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3 5 8l5 5"/></svg></button>
      <div class="ch-who" id="ch-who"></div>
      <div class="ch-acts" id="ch-acts"></div>
    </header>
    <div class="thread-box"><div class="thread" id="thread"><div class="thread-in" id="thread-in"></div></div><button type="button" class="to-bottom" id="to-bottom" hidden>scroll to bottom</button></div>
    <div class="pane" id="pane-world" hidden>
      <div class="wtools" id="wtools"></div>
      <div class="wscroll" id="wscroll"><div class="wmap" id="wmap"></div></div>
    </div>
    <div class="pane" id="pane-plan" hidden><div class="plan-in" id="plan-in"></div></div>
    <div class="pane" id="pane-board" hidden><div class="board-in" id="board-in"></div></div>
    <div class="pane" id="pane-stats" hidden><div class="board-in st-in" id="stats-in"></div></div>
    <footer class="usage" id="ch-usage" hidden></footer>
  </main>
  <aside class="gside" id="gside" hidden aria-label="成员"></aside>
</div>
<footer class="usage page" id="pg-usage" hidden></footer>
<script src="chat/vendor.js" defer></script>
<script src="chat/app.js" defer></script>
</body></html>`;
