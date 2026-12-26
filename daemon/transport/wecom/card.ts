// 中立 Card ↔ 企微 template_card (纯函数, 无 IO)。字段对照见 shared/transport.ts 文件头「现有卡 → Card」。
//
// 渲染口径 (金标准测试 tests/transport-wecom.test.ts 用 approval / ask 现有 builder 的产物逐字段比对):
//   - 带 choice → vote_interaction (只有 source / main_title / checkbox / submit_button / task_id; 企微静默吞掉 sub_title / quote /
//     选项长文案), 否则 button_interaction。
//   - 卡片放不下的东西改成**前置 markdown** (`cardPrelude`, sendCard 先发): body 原样 (含它自己的标题行, 如 `**🤔 (1/2) 题面**`);
//     选项有 short / hint 时追加 `**A.** 完整文案 — 说明` 行 (≡ 今天的 buildAskqMarkdown); vote 卡吞掉的 subtitle / quote 也并进来。
//   - 截断是适配器的事, 但今天各 builder 的口径并不统一 (title 26 / 38, 按钮 10 / 30 / 不截, source 13 / 不截) ——
//     RenderLimits 给默认值 (取实际在用的最宽松者, 企微都照单全收), 调用方可收紧。
import { z } from "zod";
import type { TemplateCard } from "@wecom/aibot-node-sdk";
import type { Addr, Card, CardAction, ButtonTone, ReplyHandle, Selection } from "../../../shared/transport.js";
import { clone, msOf, type Frame } from "./frame.js";

export interface RenderLimits {
  /** main_title 字数上限。默认 26 (审批 / askq / ask); 计划卡 / 确认卡今天放宽到 38, 它们的调用方传 38。 */
  titleMax: number;
  /** sub_title_text 字数上限。默认 480。 */
  subtitleMax: number;
  /** 按钮文案字数上限。默认 30 (askq 终态卡); ask.ts 的 /ask 是 10, 它的调用方传 10。 */
  buttonMax: number;
  /** source.desc 字数上限。默认不截 (审批卡调用方自己截到 13; Codex 审查卡 15 字今天原样发出)。 */
  fromMax: number;
}
export const DEFAULT_LIMITS: RenderLimits = { titleMax: 26, subtitleMax: 480, buttonMax: 30, fromMax: Infinity };

const TRUNC = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** 企微 style 1 / 3 / 4 ↔ primary / danger / default。 */
const STYLE: Record<ButtonTone, 1 | 3 | 4> = { primary: 1, danger: 3, default: 4 };
export const styleOf = (t: ButtonTone | undefined): 1 | 3 | 4 => STYLE[t ?? "default"];

const sourceOf = (c: Card, lim: RenderLimits): Pick<TemplateCard, "source"> =>
  c.from
    ? { source: { desc: TRUNC(c.from.label, lim.fromMax), ...(c.from.tone ? { desc_color: c.from.tone === "alert" ? 2 : 0 } : {}) } as TemplateCard["source"] }
    : {};

/** 中立 Card → 企微 template_card。 */
export const renderTemplateCard = (c: Card, over: Partial<RenderLimits> = {}): TemplateCard => {
  const lim: RenderLimits = { ...DEFAULT_LIMITS, ...over };
  const head = { ...sourceOf(c, lim), main_title: { title: TRUNC(c.title, lim.titleMax) }, task_id: c.id };
  if (c.choice) {
    return {
      card_type: "vote_interaction",
      ...head,
      checkbox: {
        question_key: c.choice.name,
        mode: c.choice.multi ? 1 : 0,
        option_list: c.choice.options.map((o) => ({ id: o.id, text: o.short ?? o.label })),
      },
      submit_button: { text: c.choice.submit.label, key: c.choice.submit.key },
    } as TemplateCard;
  }
  return {
    card_type: "button_interaction",
    ...sourceOf(c, lim),
    main_title: head.main_title,
    ...(c.quote ? { quote_area: c.quote.url ? { type: 1, url: c.quote.url, quote_text: c.quote.text } : { type: 0, quote_text: c.quote.text } } : {}),
    ...(c.subtitle ? { sub_title_text: TRUNC(c.subtitle, lim.subtitleMax) } : {}),
    ...(c.facts?.length ? { horizontal_content_list: c.facts.map((f) => ({ keyname: f.label, value: f.value })) } : {}),
    ...(c.menu?.items.length ? { action_menu: { desc: c.menu.label ?? "更多", action_list: c.menu.items.map((i) => ({ text: i.label, key: i.key })) } } : {}),
    ...(c.links?.length ? { jump_list: c.links.map((l) => ({ type: 1, title: l.label, url: l.url })) } : {}),
    task_id: head.task_id,
    // 终态 (inert) 按钮也要有 key (企微要求); 调用方给的 noop:* 原样保留, 没给才补 noop:<id>。
    button_list: (c.buttons ?? []).map((b) => ({ text: TRUNC(b.label, lim.buttonMax), style: styleOf(b.tone), key: b.key || `noop:${c.id}` })),
  } as TemplateCard;
};

const quoteMd = (t: string): string => t.split("\n").map((l) => `> ${l}`).join("\n");

/** 卡片放不下、要先发一条的 markdown; 没有 = undefined。 */
export const cardPrelude = (c: Card): string | undefined => {
  const swallowed = c.choice ? [c.subtitle, c.quote ? quoteMd(c.quote.text) : undefined] : [];
  const head = [...swallowed, c.body].filter((x): x is string => !!x && x.trim() !== "").join("\n\n");
  const opts = (c.choice?.options ?? [])
    .filter((o) => o.short !== undefined || !!o.hint)
    .map((o) => `${o.short !== undefined ? `**${o.short}.** ` : "- "}${o.label}${o.hint ? ` — ${o.hint}` : ""}`);
  const text = head && opts.length ? [head, "", ...opts].join("\n") : head || opts.join("\n");
  return text.trim() ? text : undefined;
};

// ── 点击事件 → CardAction ───────────────────────────────────────────────────────

// 实际 payload 是 XML→JSON 转出来的双层包装 (SDK 类型与它不一致): 选项 id 在
//   selected_items.selected_item[i].option_ids.option_id[j]
// 同时兼容 SDK 声明的扁平形态 (selected_items[i].option_ids[j]); XML→JSON 对只有一项的节点常折成标量 / 单对象, 也认。
const arr = <T>(x: T | T[] | undefined | null): T[] => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
const ItemSchema = z.object({
  question_key: z.string().optional(),
  option_ids: z.union([z.array(z.string()), z.string(), z.object({ option_id: z.union([z.array(z.string()), z.string()]).optional() })]).optional(),
}).passthrough();
const idsOf = (o: z.infer<typeof ItemSchema>["option_ids"]): string[] =>
  typeof o === "string" ? [o] : Array.isArray(o) ? o : arr(o?.option_id);

/** selected_items 的两种形态 (外层数组 / `{selected_item}` 包装) 拆平成 [{question, ids}]。 */
export const selectionsOf = (raw: unknown): Selection[] => {
  const outer = Array.isArray(raw) ? raw : (raw as { selected_item?: unknown } | undefined)?.selected_item;
  return arr(outer as unknown).flatMap((it) => {
    const p = ItemSchema.safeParse(it);
    return p.success ? [{ question: p.data.question_key ?? "", ids: idsOf(p.data.option_ids) }] : [];
  });
};

interface CardEventBody {
  chatid?: string; chattype?: string; create_time?: number; from?: { userid?: string };
  event?: {
    event_key?: string; task_id?: string;
    template_card_event?: { event_key?: string; task_id?: string; selected_items?: unknown };
  };
}

/** 点击帧的 {ev, key, taskId}: SDK d.ts 说 event_key 在 event 上, 实际嵌在 event.template_card_event 里, 两处都认。 */
const clickOf = (frame: Frame): { key: string; taskId: string; selected: unknown } | undefined => {
  const ev = (frame.body as CardEventBody | undefined)?.event;
  const key = ev?.template_card_event?.event_key ?? ev?.event_key ?? "";
  // 改卡时 task_id 必须与回调里的一致, 否则企微拒掉更新 —— 所以原样带出来, 不做任何规整。
  const taskId = ev?.template_card_event?.task_id ?? ev?.task_id ?? "";
  return key && taskId ? { key, taskId, selected: ev?.template_card_event?.selected_items } : undefined;
};

/** 点击事件所在的地址 (企微给得出): 群 → group, 否则点击人的单聊。 */
const clickAddr = (b: CardEventBody): Addr | undefined =>
  b.chattype === "group" && b.chatid ? { kind: "group", chat: b.chatid } : b.from?.userid ? { kind: "direct", chat: b.from.userid } : undefined;

/** 点击帧在 handle 里的形状: frame 是点击帧 (改卡用), recvAt 是收到的时刻 (5s 窗口从这里算, 不信帧里的 create_time)。 */
export interface WecomClickHandle { frame: Frame; recvAt: number }

/** `event.template_card_event` 帧 → 中立 CardAction; 不是点击 / 缺 key 或 task_id = undefined。 */
export const cardActionOf = (frame: Frame, now: number = Date.now(), who: { account?: string; humanId?: (userid: string) => string } = {}): CardAction | undefined => {
  const click = clickOf(frame);
  if (!click) return undefined;
  const b = (frame.body ?? {}) as CardEventBody;
  const addr = clickAddr(b);
  // 命名账号: 句柄带 account (registry.byId 靠它把改卡交回推卡的那个 bot), actor 带命名空间 (approvers 名单按实例前缀比)。
  const handle: ReplyHandle = { transport: "wecom", ...(who.account ? { account: who.account } : {}), data: { frame: clone(frame), recvAt: now } satisfies WecomClickHandle };
  return {
    transport: "wecom",
    ...(who.account ? { account: who.account } : {}),
    card: click.taskId,
    key: click.key,
    selections: selectionsOf(click.selected),
    actor: b.from?.userid ? (who.humanId ? who.humanId(b.from.userid) : b.from.userid) : "",
    at: b.create_time ? msOf(b.create_time) : now,
    ...(addr ? { addr } : {}),
    handle,
  };
};
