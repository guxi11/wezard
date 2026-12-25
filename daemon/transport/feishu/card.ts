// 中立 Card ↔ 飞书卡片 JSON 2.0 (纯函数)。
//   渲染: renderLarkCard(card) —— 覆盖 shared/transport.ts 头注释「现有卡 → Card」对照表里的所有卡型。
//   点击: actionOfCallback(event) —— `card.action.trigger` 回调 → CardAction。
// 官方文档 (2026-12 核实):
//   JSON 2.0 结构   https://open.feishu.cn/document/feishu-cards/card-json-v2-structure
//   按钮 (type 含 primary_filled / danger_filled, disabled, behaviors[callback|open_url])
//                   https://open.feishu.cn/document/feishu-cards/card-json-v2-components/interactive-components/button
//   表单容器 / 下拉单选 select_static / 下拉多选 multi_select_static (多选必须放表单里)
//                   https://open.feishu.cn/document/feishu-cards/card-json-v2-components/containers/form-container
//   折叠按钮组 overflow (回调 action.option = 选项 value)
//   回调结构        https://open.feishu.cn/document/feishu-cards/card-callback-communication
// 卡片内容上限 30KB (发送 / 更新接口的 230025), 所以长正文在这里截断。
import type { Card, CardAction, CardButton, Selection } from "../../../shared/transport.js";
import { makeAddr } from "./addr.js";
import type { LarkCardEvent } from "./types.js";

type J = Record<string, unknown>;

const enc = (s: string): number => Buffer.byteLength(s, "utf8");
/** 截到不超过 max 字节 (不劈开码点), 标出被砍掉多少字符。 */
export const clipBytes = (s: string, max: number): string => {
  if (enc(s) <= max) return s;
  let cut = "";
  for (const ch of s) {
    if (enc(cut + ch) > max) break;
    cut += ch;
  }
  return `${cut}…(+${[...s].length - [...cut].length})`;
};

const BODY_MAX = 14_000;
const QUOTE_MAX = 4_000;

/** 回传值: 点击回调里靠它认出「这是 corps 的卡」+ 哪张卡 + 哪个 key (+ 互斥选项)。 */
export interface CallbackValue { wz: 1; c: string; k: string; x?: string[] }
const cbValue = (card: Card, key: string, x?: string[]): CallbackValue => ({ wz: 1, c: card.id, k: key, ...(x?.length ? { x } : {}) });
const callback = (value: CallbackValue): J => ({ type: "callback", value });

const plain = (content: string): J => ({ tag: "plain_text", content });
const markdown = (content: string): J => ({ tag: "markdown", content });

/** 围栏比内容里最长的反引号串再长一档, 内容里有 ``` 也不会提前收口。 */
const codeFence = (text: string): string => {
  const run = Math.max(2, ...(text.match(/`+/g) ?? []).map((m) => m.length));
  const f = "`".repeat(run + 1);
  return `${f}\n${text}\n${f}`;
};

const buttonType = (b: CardButton): string => (b.tone === "danger" ? "danger_filled" : b.tone === "primary" ? "primary_filled" : "default");

const buttonOf = (card: Card, b: CardButton): J => ({
  tag: "button",
  type: buttonType(b),
  size: "medium",
  text: plain(b.label),
  // 终态指示按钮: 画成禁用 (点不了); 仍带回传值, 万一客户端放行也能被认出来 (业务上无效果)
  ...(b.inert ? { disabled: true } : {}),
  behaviors: [callback(cbValue(card, b.key))],
});

/** 一排按钮: column_set + flow (窄屏自动换行)。 */
const buttonRow = (card: Card, buttons: CardButton[]): J => ({
  tag: "column_set",
  flex_mode: "flow",
  horizontal_spacing: "8px",
  columns: buttons.map((b) => ({ tag: "column", width: "auto", elements: [buttonOf(card, b)] })),
});

const choiceForm = (card: Card): J => {
  const ch = card.choice!;
  const exclusive = ch.options.filter((o) => o.exclusive).map((o) => o.id);
  return {
    tag: "form",
    name: `form_${card.id}`.slice(0, 60),
    elements: [
      {
        tag: ch.multi ? "multi_select_static" : "select_static",
        name: ch.name, // 回调 form_value 的键 = 题目键
        required: true,
        placeholder: plain(ch.multi ? "请选择 (可多选)" : "请选择"),
        options: ch.options.map((o) => ({ text: plain(o.label), value: o.id })),
      },
      {
        tag: "button",
        name: "submit",
        type: "primary_filled",
        text: plain(ch.submit.label),
        form_action_type: "submit",
        behaviors: [callback(cbValue(card, ch.submit.key, exclusive))],
      },
    ],
  };
};

/** 次要动作 (企微「⋯」) → 折叠按钮组; 选项 value = key, 点击回调 action.option。 */
const menuOf = (card: Card): J => ({
  tag: "overflow",
  options: card.menu!.items.map((i) => ({ text: plain(i.label), value: i.key })),
  behaviors: [callback(cbValue(card, ""))],
});

const hintLines = (card: Card): string[] =>
  (card.choice?.options ?? []).filter((o) => o.hint).map((o) => `- **${o.label}** — ${o.hint}`);

// 已决 (只剩终态按钮) 的卡一律变灰, 危险卡的红色只留给还待决的
const headerTemplate = (card: Card): string =>
  card.buttons?.length && card.buttons.every((b) => b.inert) ? "grey"
  : card.from?.tone === "alert" ? "red"
  : "blue";

/** 中立 Card → 飞书卡片 JSON 2.0 对象 (发送时再 JSON.stringify)。 */
export const renderLarkCard = (card: Card): J => {
  const facts = (card.facts ?? []).map((f) => `**${f.label}**: ${f.value}`).join("\n");
  const links = (card.links ?? []).map((l) => `[${l.label}](${l.url})`).join(" · ");
  const quote = card.quote
    ? [codeFence(clipBytes(card.quote.text, QUOTE_MAX)), ...(card.quote.url ? [`[🔍 查看详情](${card.quote.url})`] : [])].join("\n")
    : "";
  const hints = hintLines(card).join("\n");
  const buttons = card.buttons ?? [];
  const elements: J[] = [
    ...[card.subtitle, card.body && clipBytes(card.body, BODY_MAX), quote, facts, hints, links]
      .filter((s): s is string => !!s && s.trim() !== "")
      .map(markdown),
    ...(card.choice ? [choiceForm(card)] : []),
    ...(buttons.length ? [buttonRow(card, buttons)] : []),
    ...(card.menu?.items.length ? [menuOf(card)] : []),
  ];
  return {
    schema: "2.0",
    // update_multi: 更新接口要求前后都显式声明 (共享卡片); 2.0 也只支持 true
    config: { update_multi: true, summary: { content: card.title } },
    header: {
      title: plain(card.title),
      ...(card.from?.label ? { subtitle: plain(card.from.label) } : {}),
      template: headerTemplate(card),
    },
    body: { elements: elements.length ? elements : [markdown(" ")] },
  };
};

export const larkCardJson = (card: Card): string => JSON.stringify(renderLarkCard(card));

/** 占位气泡 / 收口答复用的最小卡: 只有一段 markdown。 */
export const markdownCardJson = (md: string): string =>
  JSON.stringify({ schema: "2.0", config: { update_multi: true }, body: { elements: [markdown(md || " ")] } });

// ── 点击 → CardAction ───────────────────────────────────────────────────────

const asValue = (v: unknown): Partial<CallbackValue> | undefined => {
  const o = typeof v === "string" ? (() => { try { return JSON.parse(v) as unknown; } catch { return undefined; } })() : v;
  return o && typeof o === "object" && (o as { wz?: unknown }).wz === 1 ? (o as Partial<CallbackValue>) : undefined;
};

/** 飞书回调的 create_time: 文档写「微秒」, 实测样例 16 位 —— 统一成毫秒; 取不到就用 now。 */
const msOf = (t: string | undefined, now: number): number => {
  const n = Number(t);
  return !Number.isFinite(n) || n <= 0 ? now : n > 1e14 ? Math.round(n / 1000) : n;
};

/** 表单提交值 → 各题选中的 id; 互斥选项 (askq 的「聊聊 / 去 CLI」) 被选中时只保留它 (飞书下拉没有原生互斥)。 */
const selectionsOf = (form: Record<string, unknown> | undefined, exclusive: string[]): Selection[] =>
  Object.entries(form ?? {}).map(([question, v]) => {
    const ids = (Array.isArray(v) ? v : [v]).map((x) => String(x ?? "")).filter((x) => x !== "");
    const hit = ids.find((i) => exclusive.includes(i));
    return { question, ids: hit ? [hit] : ids };
  });

/**
 * `card.action.trigger` (拍平后的事件) → CardAction; 不是 corps 发的卡 / 缺关键字段 = undefined。
 * key 取值: 按钮 / 表单提交 = 回传值里的 k; 折叠按钮组 = action.option (被点的菜单项 key)。
 */
export const actionOfCallback = (ev: LarkCardEvent, now: number, account?: string): CardAction | undefined => {
  const v = asValue(ev.action?.value);
  const open = ev.operator?.open_id;
  if (!v?.c || !open) return undefined;
  const key = ev.action.tag === "overflow" ? ev.action.option : v.k;
  if (key === undefined || key === "") return undefined;
  const msgId = ev.context?.open_message_id;
  const acct = account ? { account } : {};
  return {
    transport: "feishu",
    ...acct,
    card: v.c,
    key,
    selections: selectionsOf(ev.action.form_value, v.x ?? []),
    actor: makeAddr(account).humanId(open),
    at: msOf(ev.create_time, now),
    handle: { transport: "feishu", ...acct, data: { cardId: v.c, ...(ev.event_id ? { clickId: ev.event_id } : {}), ...(msgId ? { messageId: msgId } : {}), ...(ev.context?.open_chat_id ? { chatId: ev.context.open_chat_id } : {}) } },
  };
};
