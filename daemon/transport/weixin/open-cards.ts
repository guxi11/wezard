// 「挂着、等人回数字」的卡 (取代 weixin-port 的 cards 表): 编号菜单没有按钮, 人回的数字要对回是哪张卡。
// 语义原样搬自 weixin-port: 24h TTL; 同 id 重发顶替旧条目并沿用旧短码; 发卡时 id 在待决表里 (tracked) 的卡,
// 之后待决表里没了就是已了结 (超时 / CLI 先答 / ⏱ 窗口自动放行 / /ask —— 这些路径都不改卡, 等不到 updateCard)。
// 「待决表」由 integrate 注入 (daemon/pending.ts getPending), 适配器不 import 它。
import { mintCode } from "../../../shared/wx-text.js";
import { cardMenuOf } from "../../../shared/card.js";
import type { Card } from "../../../shared/transport.js";

export const CARD_TTL_MS = 24 * 3600_000;

export interface OpenCard { code: string; card: Card; at: number; tracked: boolean }

export interface OpenCards {
  /** 此刻仍作数的卡 (顺带清掉过期 / 已了结的)。 */
  live(chat: string): OpenCard[];
  /** 登记一张新发的卡并返回它的短码; 没有可回的数字 (纯展示卡) 不登记, 但仍给个码。 */
  add(chat: string, c: Card): string;
  /** 点击后摘掉; 返回被摘的那张 (改卡回执要用它的短码)。查原表而不是 live: 点击一 resolve 它就已不在待决表里了。 */
  take(chat: string, cardId: string): OpenCard | undefined;
  /** 摘掉指定条目。 */
  drop(chat: string, c: OpenCard): void;
}

export const createOpenCards = (pending: (cardId: string) => boolean, now: () => number = Date.now): OpenCards => {
  const book = new Map<string, OpenCard[]>();
  const live = (chat: string): OpenCard[] => {
    const t = now();
    const xs = (book.get(chat) ?? []).filter((c) => t - c.at < CARD_TTL_MS && (!c.tracked || pending(c.card.id)));
    book.set(chat, xs);
    return xs;
  };
  return {
    live,
    add: (chat, c) => {
      const open = live(chat);
      const prev = c.id ? open.find((x) => x.card.id === c.id) : undefined;
      const code = prev?.code ?? mintCode(new Set(open.map((x) => x.code)));
      if (cardMenuOf(c).kind !== "none") {
        book.set(chat, [...open.filter((x) => x !== prev), { code, card: c, at: now(), tracked: !!c.id && pending(c.id) }]);
      }
      return code;
    },
    take: (chat, cardId) => {
      const open = book.get(chat) ?? [];
      const hit = open.find((x) => x.card.id === cardId);
      if (hit) book.set(chat, open.filter((x) => x !== hit));
      return hit;
    },
    drop: (chat, c) => { book.set(chat, (book.get(chat) ?? []).filter((x) => x !== c)); },
  };
};
