import assert from "node:assert/strict";
import type { WSClient, WsFrame } from "@wecom/aibot-node-sdk";
import { ConfigSchema } from "../shared/config.js";
import { bindTagLinker, parseTagHeader } from "../shared/session-label.js";
import { endsWithBotFooter, FOOTER_GLYPHS, footerLinks, withMessageFooter, withoutMessageFooter } from "../shared/message-footer.js";
import { getLastResponse, installResponseTracker } from "../daemon/last-response.js";
import { footerTarget, responseFormatPolicy } from "../daemon/message-format.js";

const home = "user:admin", worker = `${home}#worker`, foreignDefault = "chat:wrOther~bot", voice = `${home}#voice`;
const known = [home, worker, foreignDefault, voice];
const nameOf = (t: string) => t === home ? "default" : t === worker ? "worker" : t === voice ? "voice" : "other";
const urlOf = (t: string) => `https://own.test/base/role?id=ticket&role=${encodeURIComponent(t)}`;
const resolve = (n: string) => known.find((t) => nameOf(t) === n);
const trusted = (u: string) => footerTarget(u, "https://own.test/base/", () => worker, (t) => known.includes(t));
bindTagLinker({ urlOf, nameOf, resolve, targetOfUrl: trusted, voiceOf: (t) => t === voice ? home : t, known: (n) => known.some((t) => nameOf(t) === n) });
const cfg = ConfigSchema.parse({ bot: { botId: "test", secret: "test" }, chats: { corps: home, other: foreignDefault } });
const policy = responseFormatPolicy(cfg, { chatid: "admin" }, urlOf)!;
const head = (t: string) => `[.${nameOf(t)}](${urlOf(t)}): `;
const footer = ` [✦](${urlOf(home)})`;
const bodyLink = `[.worker](${urlOf(worker)})`;
// 署名一律裸 `name：` (名字外不包反引号, 2026-11-16 人口径: 反引号在企微渲染成代码样式); 链接统一落尾部 ✦。
const bare = (t: string, body: string) => `${nameOf(t)}： ${body} [✦](${urlOf(t)})`;
const signed = bare;
assert.equal(withMessageFooter(`${head(home)}hello \n\t`, policy), bare(home, "hello"));
assert.equal(withMessageFooter(`${head(worker)}hello`, policy), signed(worker, "hello"));
assert.equal(withMessageFooter(signed(worker, "hello"), policy), signed(worker, "hello"), "signed header is idempotent");
assert.equal(withMessageFooter(`${head(foreignDefault)}hello`, policy), signed(foreignDefault, "hello"));
assert.equal(withMessageFooter(`${head(voice)}hello`, policy), signed(voice, "hello"), "voiceOf never impersonates the true default");
// ✨ (老版 footer 记号) 不再被识别为身份来源: 没有头也没有 ✦ 的消息原样通过。
assert.equal(withMessageFooter(`answer [✨](${urlOf(worker)})`, policy), `answer [✨](${urlOf(worker)})`);
assert.equal(withMessageFooter(`answer [✨](${urlOf(home)}) [✦](${urlOf(home)})`, policy), bare(home, `answer [✨](${urlOf(home)})`));
// 行首的链接名 = 发话方头 (不是正文): body-leading 的 linked-name 被当 sender 消费。
assert.equal(withMessageFooter(`${head(home)}${bodyLink}: answer`, policy), bare(home, ": answer"));
assert.equal(withMessageFooter(`${bodyLink}: answer [✨](${urlOf(home)})`, policy), signed(worker, `answer [✨](${urlOf(home)})`));
assert.equal(withMessageFooter("unknown raw text", policy), "unknown raw text", "unknown sender does not become default");
assert.equal(withMessageFooter(`only [✦](https://foreign.test/role?id=article)`, policy), "only [✦](https://foreign.test/role?id=article)");
assert.equal(withoutMessageFooter(`answer${footer}`), "answer");
for (const glyph of ["✦", "✨"]) for (const u of ["https://foreign.test/role?id=article", "https://foreign.test/chat?id=article", "https://own.test/wrong/role?id=article"]) {
  const external = `[${glyph}](${u})`;
  assert.equal(withoutMessageFooter(external), external);
  assert.equal(withMessageFooter(`${head(home)}answer ${external}`, policy), bare(home, `answer ${external}`));
}
// 头后紧跟的链接名是对话对象 (peer 后缀), 一并剥掉。
assert.deepEqual(parseTagHeader(`[.old](${urlOf(worker)}): ${bodyLink}`), { fromBot: true, tag: "worker", body: "" });

const calls: string[] = [];
const client = {
  isConnected: true,
  replyStream: async (_f: unknown, _id: string, c: string) => { calls.push(c); return {} as WsFrame; },
  replyStreamWithCard: async (_f: unknown, _id: string, c: string) => { calls.push(c); return {} as WsFrame; },
  sendMessage: async (_id: string, b: any) => { calls.push(b.markdown?.content ?? ""); return {} as WsFrame; },
} as unknown as WSClient;
installResponseTracker(client, undefined, () => true, (c) => responseFormatPolicy(cfg, c, urlOf));
const frame = { headers: { req_id: "test" }, body: { chattype: "single", from: { userid: "admin" } } } as any;
const senders = [
  (c: string) => client.replyStream(frame, "s", c, true),
  (c: string) => client.replyStreamWithCard(frame, "s", c, true),
  (c: string) => client.sendMessage("admin", { msgtype: "markdown", markdown: { content: c } }),
];
{
  cfg.chatPolicy[home] = { stewardBudget: 4 };
  for (const send of senders) {
    await send(`${head(home)}hello`); assert.equal(calls.at(-1), bare(home, "hello"));
    await send(`${head(worker)}hello`); assert.equal(calls.at(-1), signed(worker, "hello"));
    // 头后只剩一个 peer 链接 ⇒ 空 payload, 被 gate 拦下不投递。
    { const n = calls.length; await send(`${head(home)}${bodyLink}`); assert.equal(calls.length, n, "a body containing only a name link is a peer suffix, not body"); }
    const count = calls.length;
    await send(head(home)); await send(`[✦](${urlOf(home)})`);
    for (const sender of [home, worker]) await send(`${head(sender)} [✦](${urlOf(sender)})`);
    assert.equal(calls.length, count, "empty payload gate survives headers and footer chrome");
    // ✨ 是老版 footer 记号, 现按正文算: 头 + ✨ 链接 = 有正文, 照常投递 (带新署名)。
    await send(`${head(home)} [✨](${urlOf(home)})`); assert.equal(calls.at(-1), bare(home, `[✨](${urlOf(home)})`));
    await send(`${head(worker)} [✨](${urlOf(worker)})`); assert.equal(calls.at(-1), signed(worker, `[✨](${urlOf(worker)})`));
    const external = "[✦](https://foreign.test/role?id=article)";
    await send(external); assert.equal(calls.at(-1), external, "foreign link-only message is delivered");
  }
}
assert.equal(getLastResponse(home), "[✦](https://foreign.test/role?id=article)");
// ── 多入口 (detailLinks = 一串 URL): 尾部按序全挂, 第一条 ✦、往后依次换 emoji; 身份由第一条认 ──
{
  const roots = ["http://192.168.1.5:17890", "https://pub.test/wz", "https://third.test"];
  const urlsOf = (t: string) => roots.map((root) => `${root}/role?id=ticket&role=${encodeURIComponent(t)}`);
  const multiTrusted = (u: string) => footerTarget(u, roots, (t) => known.includes(t));
  bindTagLinker({ urlOf: (t) => urlsOf(t)[0]!, urlsOf, nameOf, resolve, targetOfUrl: multiTrusted, voiceOf: (t) => t === voice ? home : t, known: (n) => known.some((t) => nameOf(t) === n) });
  const mhead = (t: string) => `[.${nameOf(t)}](${urlsOf(t)[0]}): `;
  const tail = (t: string) => `[✦](${urlsOf(t)[0]}) [🌐](${urlsOf(t)[1]}) [🔗](${urlsOf(t)[2]})`;
  const multi = (t: string, body: string) => `${nameOf(t)}： ${body} ${tail(t)}`;
  assert.deepEqual(FOOTER_GLYPHS.slice(0, 3), ["✦", "🌐", "🔗"], "第一个 ✦, 之后各不相同");
  assert.equal(new Set(FOOTER_GLYPHS).size, FOOTER_GLYPHS.length, "记号互不相同");
  assert.equal(withMessageFooter(`${mhead(worker)}hello`, policy), multi(worker, "hello"), "全部入口按序挂在尾部, 记号依次不同");
  assert.equal(withMessageFooter(multi(worker, "hello"), policy), multi(worker, "hello"), "多条尾部幂等");
  assert.deepEqual(footerLinks(`hello ${tail(worker)}`), urlsOf(worker), "尾部解析回 URL 列表");
  assert.equal(withoutMessageFooter(`hello ${tail(worker)}`), "hello", "整串尾部一起剥掉");
  assert.equal(withMessageFooter(`hello\n\n${tail(home)}`, policy), multi(home, "hello"), "尾部在另一行也认");
  assert.equal(multiTrusted(urlsOf(worker)[1]!), worker, "第二个入口的链接同样认得出是自己的");
  assert.equal(multiTrusted("https://foreign.test/role?id=x&role=" + encodeURIComponent(worker)), undefined, "别人的根不认");
  assert.ok(endsWithBotFooter(`结论 ${tail(worker)}`), "别的机器人的多入口尾巴也算机器人尾巴");
  const turnHead = `[.worker](${urlsOf(worker)[0]!.replace("id=ticket", "id=turn1")}): `;
  assert.equal(withMessageFooter(`${turnHead}hi`, policy), multi(worker, "hi").replaceAll("id=ticket", "id=turn1"), "头上的票据 (本轮 turn) 同时落到每个入口");
  const foreign = `[🌐](https://foreign.test/role?id=article)`;
  assert.equal(withoutMessageFooter(`only ${foreign}`), `only ${foreign}`, "外来多入口尾巴原样保留");
  assert.equal(withMessageFooter(`${mhead(worker)}x [✨](${urlsOf(worker)[0]})`, policy), multi(worker, `x [✨](${urlsOf(worker)[0]})`), "✨ 仍按正文算");
  // 单入口时仍是老的 `[✦](url)`。
  roots.length = 1;
  assert.equal(withMessageFooter(`${mhead(worker)}hello`, policy), `worker： hello [✦](${urlsOf(worker)[0]})`, "单入口 = 老格式");
}
console.log("message-footer tests passed");
