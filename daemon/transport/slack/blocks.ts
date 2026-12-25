// 中立 Card ↔ Slack Block Kit 的纯函数。依据 docs.slack.dev:
//   - section: text(mrkdwn) ≤ 3000 字符, fields ≤ 10 个 (每个 ≤ 2000), accessory 可放 overflow
//   - context: ≤ 10 个元素; actions: ≤ 25 个元素; 一条消息 ≤ 50 个块
//   - button: text(plain_text) ≤ 75, value ≤ 2000, action_id ≤ 255, style = primary | danger (缺省 = 默认色)
//   - checkboxes / radio_buttons: options ≤ 10; static_select / multi_static_select: options ≤ 100; option.value ≤ 150, text / description ≤ 75
//   - overflow: options ≤ 5 (= 企微 action_menu 的「⋯」)
//   - block_id ≤ 255, 「消息更新时应换新的 block_id」(否则有状态元素会带着旧选中态)
//   - block_actions 的 payload.state.values[block_id][action_id] 带所有有状态元素的当前选中 (checkboxes / radio / select 每次变动都会发一次
//     block_actions, 点「提交」按钮时用 state 收齐作答)
//
// 卡 id / 点击键的往返: 卡 id 编进每个 actions 块的 block_id (`agt:<卡id>#<角色>[@<版本>]`), 按钮的 value = 点击键, 选项的 value = `o:<id>` / `x:<id>`
// (x = exclusive 哨兵项: 提交时它与别的选项互斥, Block Kit 表达不了「选了它就取消别的」, 在解析时兜住), 所以点击解析不依赖进程内存, reload 后老卡照样能点。
import type { Card, CardAction, CardOption, Selection } from "../../../shared/transport.js";
import { makeSlackAddr } from "./addr.js";
import { SLACK_BLOCK_TEXT_CHARS, clip, toMrkdwn } from "./mrkdwn.js";

export type SlackBlock = { type: string } & Record<string, unknown>;
export interface SlackMessage { text: string; blocks: SlackBlock[] }

/** 卡 id 编进 block_id 后不能超过 255 字符 (前后缀占 ~12)。 */
export const MAX_CARD_ID = 240;
const BTN_TEXT = 75;
const OPT_TEXT = 75;
const OPT_VALUE = 150;
const OVERFLOW_MAX = 5;
const RADIO_MAX = 10;
const SELECT_MAX = 100;
const FIELDS_MAX = 10;
const ACTIONS_MAX = 25;

const plain = (s: string, n: number): { type: "plain_text"; text: string; emoji: true } => ({ type: "plain_text", text: clip(s.trim() || "·", n), emoji: true });
const mrk = (s: string): { type: "mrkdwn"; text: string } => ({ type: "mrkdwn", text: clip(s, SLACK_BLOCK_TEXT_CHARS) });

// ── block_id 编解码 ─────────────────────────────────────────────────────────
type Role = "btn" | "menu" | "q" | "sub";
const blockIdOf = (card: string, role: Role, rev: string): string => `agt:${card}#${role}${rev ? `@${rev}` : ""}`;
const BLOCK_ID = /^agt:(.+)#(btn|menu|q|sub)(?:@[A-Za-z0-9]+)?$/;
export const parseBlockId = (id: unknown): { card: string; role: Role } | undefined => {
  const m = typeof id === "string" ? BLOCK_ID.exec(id) : null;
  return m ? { card: m[1]!, role: m[2] as Role } : undefined;
};

const optValue = (o: CardOption): string => `${o.exclusive ? "x" : "o"}:${o.id}`.slice(0, OPT_VALUE);
const parseOptValue = (v: unknown): { id: string; exclusive: boolean } | undefined => {
  const m = typeof v === "string" ? /^([ox]):(.*)$/s.exec(v) : null;
  return m ? { id: m[2]!, exclusive: m[1] === "x" } : undefined;
};

// ── Card → blocks ───────────────────────────────────────────────────────────
const optionOf = (o: CardOption, mrkdwnText: boolean): Record<string, unknown> => ({
  text: mrkdwnText ? mrk(clip(o.short ? `${o.short}. ${o.label}` : o.label, OPT_TEXT)) : plain(o.short ? `${o.short}. ${o.label}` : o.label, OPT_TEXT),
  value: optValue(o),
  ...(o.hint ? { description: plain(o.hint, OPT_TEXT) } : {}),
});

/** 选项控件: 单选 ≤10 个 radio_buttons、更多 static_select; 多选 ≤10 个 checkboxes、更多 multi_static_select。 */
const choiceElement = (card: Card, rev: string): { blocks: SlackBlock[] } => {
  const ch = card.choice!;
  const opts = ch.options.slice(0, SELECT_MAX);
  const actionId = `q:${ch.name}`.slice(0, 255);
  const small = opts.length <= RADIO_MAX;
  const element: Record<string, unknown> = small
    ? { type: ch.multi ? "checkboxes" : "radio_buttons", action_id: actionId, options: opts.map((o) => optionOf(o, true)) }
    : {
        type: ch.multi ? "multi_static_select" : "static_select", action_id: actionId,
        placeholder: plain("选择…", 150), options: opts.map((o) => optionOf(o, false)),
      };
  // 选项文案被 75 字截断时, 把完整文案 + 说明列在上面的 section 里 (企微那边是「前置 markdown 消息」)
  const needsList = opts.some((o) => (o.short ? `${o.short}. ${o.label}` : o.label).length > OPT_TEXT);
  const list = needsList ? [{ type: "section", text: mrk(opts.map((o) => `${o.short ? `*${o.short}.* ` : "•"} ${toMrkdwn(o.label)}${o.hint ? `\n    _${toMrkdwn(o.hint)}_` : ""}`).join("\n")) }] : [];
  return {
    blocks: [
      ...list,
      { type: "actions", block_id: blockIdOf(card.id, "q", rev), elements: [element] },
      { type: "actions", block_id: blockIdOf(card.id, "sub", rev), elements: [{ type: "button", action_id: "submit", text: plain(ch.submit.label, BTN_TEXT), style: "primary", value: ch.submit.key }] },
    ],
  };
};

/** 中立 Card → Slack 消息 {text 兜底, blocks}。rev = 改卡版本号 (换 block_id, 让有状态元素重置)。 */
export const renderBlocks = (card: Card, rev = ""): SlackMessage => {
  const buttons = (card.buttons ?? []).slice(0, ACTIONS_MAX);
  const live = buttons.filter((b) => !b.inert);
  const inert = buttons.filter((b) => b.inert);
  const menu = (card.menu?.items ?? []).slice(0, OVERFLOW_MAX);
  const blocks: SlackBlock[] = [
    ...(card.from?.label ? [{ type: "context", elements: [mrk(`${card.from.tone === "alert" ? "🚨 " : ""}${toMrkdwn(card.from.label)}`)] }] : []),
    // 标题 (+ 副标题) 一个 section; 次要动作 = 右侧 overflow「⋯」
    {
      type: "section",
      text: mrk(`*${toMrkdwn(card.title).replace(/\*/g, "")}*${card.subtitle ? `\n${toMrkdwn(card.subtitle)}` : ""}`),
      ...(menu.length ? {
        block_id: blockIdOf(card.id, "menu", rev),
        accessory: {
          type: "overflow", action_id: "menu",
          options: menu.map((i) => ({ text: plain(i.label, OPT_TEXT), value: i.key.slice(0, OPT_VALUE) })),
        },
      } : {}),
    },
    ...(card.body ? chunkSections(toMrkdwn(card.body)) : []),
    ...(card.quote?.text ? [{ type: "section", text: mrk("```\n" + clip(card.quote.text.replace(/```/g, "`\u200b``"), SLACK_BLOCK_TEXT_CHARS - 20) + "\n```") }] : []),
    ...(card.facts?.length ? [{ type: "section", fields: card.facts.slice(0, FIELDS_MAX).map((f) => mrk(`*${toMrkdwn(f.label).replace(/\*/g, "")}*\n${toMrkdwn(f.value)}`)) }] : []),
    ...(card.links?.length || card.quote?.url ? [{
      type: "context",
      elements: [mrk([
        ...(card.quote?.url ? [linkOf("详情", card.quote.url)] : []),
        ...(card.links ?? []).map((l) => linkOf(l.label, l.url)),
      ].join("  ·  "))],
    }] : []),
    ...(card.choice ? choiceElement(card, rev).blocks : []),
    ...(live.length ? [{
      type: "actions", block_id: blockIdOf(card.id, "btn", rev),
      elements: live.map((b, i) => ({
        type: "button", action_id: `b${i}`, text: plain(b.label, BTN_TEXT), value: b.key,
        ...(b.tone === "danger" ? { style: "danger" } : b.tone === "primary" ? { style: "primary" } : {}),
      })),
    }] : []),
    // 终态 (inert) 按钮不画成按钮: 画成一行状态文字, 点不了也就不会合成无用点击
    ...(inert.length ? [{ type: "context", elements: [mrk(inert.map((b) => `→ ${toMrkdwn(b.label)}`).join("   "))] }] : []),
  ];
  return { text: clip([card.from?.label, card.title, card.subtitle].filter(Boolean).join(" · ").replace(/\s+/g, " "), 200) || card.title, blocks };
};

const linkOf = (label: string, url: string): string =>
  /^https?:\/\//.test(url) ? `<${url.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}|${toMrkdwn(label).replace(/[|<>]/g, " ")}>` : toMrkdwn(label);

/** 长正文切成若干 section (每块 ≤ 3000 字符, 在换行处断)。 */
const chunkSections = (mrkdwn: string): SlackBlock[] => {
  const out: string[] = [];
  let cur = "";
  for (const line of mrkdwn.split("\n")) {
    const piece = line.length > SLACK_BLOCK_TEXT_CHARS ? clip(line, SLACK_BLOCK_TEXT_CHARS) : line;
    if (cur && cur.length + 1 + piece.length > SLACK_BLOCK_TEXT_CHARS) { out.push(cur); cur = piece; }
    else cur = cur ? `${cur}\n${piece}` : piece;
  }
  if (cur.trim()) out.push(cur);
  return out.slice(0, 10).map((t) => ({ type: "section", text: mrk(t) }));
};

// ── block_actions → 点击 ────────────────────────────────────────────────────
type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" ? (v as Rec) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

export interface ClickAt { channel: string; ts: string; thread_ts?: string }

export type Click =
  | { kind: "action"; action: Omit<CardAction, "transport" | "handle">; at: ClickAt }
  | { kind: "ignore"; reason: string };

const valuesOf = (el: Rec): Array<{ id: string; exclusive: boolean }> =>
  [...(el.selected_option ? [el.selected_option] : []), ...(Array.isArray(el.selected_options) ? el.selected_options : [])]
    .map((o) => parseOptValue(rec(o).value))
    .filter((x): x is { id: string; exclusive: boolean } => !!x);

/** 点「提交」时从 state.values 收各题作答; 选中 exclusive 项 → 只留它 (哨兵项与别的选项互斥)。 */
export const selectionsOf = (state: unknown): Selection[] =>
  Object.entries(rec(rec(state).values)).flatMap(([blockId, byAction]) =>
    parseBlockId(blockId)?.role !== "q" ? [] : Object.entries(rec(byAction)).flatMap(([actionId, el]) => {
      const picked = valuesOf(rec(el));
      const sentinel = picked.find((p) => p.exclusive);
      return [{ question: actionId.replace(/^q:/, ""), ids: sentinel ? [sentinel.id] : picked.map((p) => p.id) }];
    }));

/** 一个 interactive payload → 点击 / 忽略。选项变动 (radio / checkbox / select) 与非本系统卡的点击都是 ignore。 */
export const clickOf = (payload: unknown, now: number = Date.now(), account?: string): Click => {
  const p = rec(payload);
  if (p.type !== "block_actions") return { kind: "ignore", reason: `payload type ${String(p.type)}` };
  const actions = Array.isArray(p.actions) ? p.actions.map(rec) : [];
  const hit = actions.map((a) => ({ a, id: parseBlockId(a.block_id) })).find((x) => x.id);
  if (!hit?.id) return { kind: "ignore", reason: "not an agentteam card" };
  const { a, id } = hit as { a: Rec; id: NonNullable<typeof hit.id> };
  if (id.role === "q") return { kind: "ignore", reason: "interim selection" };
  const key = id.role === "menu" ? str(rec(a.selected_option).value) : str(a.value);
  const actor = str(rec(p.user).id);
  const channel = str(rec(p.channel).id) ?? str(rec(p.container).channel_id);
  const msg = rec(p.message);
  const ts = str(msg.ts) ?? str(rec(p.container).message_ts);
  if (!key || !actor || !channel || !ts) return { kind: "ignore", reason: "incomplete payload" };
  const threadTs = str(msg.thread_ts) ?? str(rec(p.container).thread_ts);
  // DM 里的话题不另开 room (与入站同口径): 先判 DM
  const addr: CardAction["addr"] = channel.startsWith("D")
    ? { kind: "direct", chat: actor }
    : threadTs ? { kind: "thread", container: channel, root: threadTs } : { kind: "group", chat: channel };
  const actionTs = Number.parseFloat(str(a.action_ts) ?? "");
  return {
    kind: "action",
    at: { channel, ts, ...(threadTs ? { thread_ts: threadTs } : {}) },
    action: {
      card: id.card, key,
      selections: id.role === "sub" ? selectionsOf(p.state) : [],
      actor: makeSlackAddr(account).whoOf(actor),
      at: Number.isFinite(actionTs) ? Math.round(actionTs * 1000) : now,
      addr,
    },
  };
};
