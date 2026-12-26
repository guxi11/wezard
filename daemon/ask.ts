// /card and /ask endpoints.
//  - /ask 产出中立 Card, 经 CardPort 发出 (企微适配器渲染), 点击由 CardAction 消费, 并过 approvers 闸 (见 card-port.ts)。
//  - /card 是企微专有逃生口: 调用方给的是**原始 TemplateCard**, 无损进不了中立 Card (字段集合是企微的超集: 任意 card_type / 模板字段),
//    所以原样转发给企微 client, 不经 CardPort / 不改卡 / 不拦 approvers (它没有任何点击回调, 点击落在别人的监听里)。
import type { WSClient, TemplateCard } from "@wecom/aibot-node-sdk";
import type { Logger } from "pino";
import type { Config } from "../shared/config.js";
import { baseOfKey, tagBadge } from "../shared/session-label.js";
import type { ButtonTone, Card, CardAction } from "../shared/transport.js";
import { makeClickGuard, resolveCardPort, type CardPort } from "./card-port.js";
import type { Handler } from "./http.js";
import { json, readBody } from "./http.js";
import { reachable } from "./reach.js";
import { unclaimedRefusal } from "./outbound.js";
import { createPending, resolvePending } from "./pending.js";
import { cardActionOf, type Frame } from "./transport/wecom/index.js";

const stripPrefix = (s: string): string => {
  const i = s.indexOf(":");
  const rest = i >= 0 ? s.slice(i + 1) : s;
  const h = rest.indexOf("#");
  return h >= 0 ? rest.slice(0, h) : rest;
};

interface CardReq {
  chat: string;
  card: TemplateCard;
}

export const makeCardHandler = (client: WSClient, log: Logger): Handler => {
  return async (req, res) => {
    const body = (await readBody(req)) as Partial<CardReq>;
    const chat = body.chat ?? "";
    const card = body.card;
    if (!chat || !card) {
      json(res, 400, { ok: false, error: "missing chat or card" });
      return;
    }
    // /card 只认默认企微 client: 带命名空间的 room (命名企微 / 飞书 …) 绝不退回它 (stripPrefix 会剥成默认 bot 里同名的人)。
    const refused = unclaimedRefusal(baseOfKey(chat));
    if (refused) {
      json(res, 404, { ok: false, error: refused });
      return;
    }
    if (!reachable(client, chat)) {
      json(res, 503, { ok: false, error: "ws_disconnected" });
      return;
    }
    try {
      await client.sendMessage(stripPrefix(chat), { msgtype: "template_card", template_card: card });
      json(res, 200, { ok: true });
    } catch (e) {
      log.error({ err: (e as Error).message }, "send card failed");
      json(res, 502, { ok: false, error: (e as Error).message });
    }
  };
};

interface AskReq {
  chat: string;
  title: string;
  detail?: string;
  options: Array<{ key: string; label: string; style?: number }>;
  timeoutSec: number;
}

const TRUNC = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const askKey = (reqId: string, choiceKey: string): string => `ASK|${reqId}|${choiceKey}`;
export const decodeAskKey = (s: string): { reqId: string; choice: string } | undefined => {
  if (!s.startsWith("ASK|")) return undefined;
  const [, reqId, choice] = s.split("|");
  if (!reqId || !choice) return undefined;
  return { reqId, choice };
};

/** 企微 style 1 / 3 / 4 → primary / danger / default; 缺省 primary (今天 `o.style ?? 1`); 2 (灰) 中立契约里没有 → default。 */
const toneOf = (style: number | undefined): ButtonTone => (style === 3 ? "danger" : style === 4 || style === 2 ? "default" : "primary");

const isCardPort = (x: WSClient | CardPort): x is CardPort => typeof (x as CardPort).sendCard === "function";

/** /ask 的 room: target key 去掉 #slot (CardPort 以 room 为地址; 适配器自己解出原生 chatid)。 */
const roomOf = (chat: string): string => chat.split("#")[0] ?? chat;

/** `src` 是 CardPort (接线后) 或现有 WSClient (过渡期, 包成企微 Transport); 过渡期要 `cfg` 才能让适配器读到热配置 (分块阈值 / 已知频道)。 */
export const makeAskHandler = (src: WSClient | CardPort, log: Logger, cfg?: Config): Handler => {
  const cards = isCardPort(src) ? src : resolveCardPort({ client: src, log, ...(cfg ? { cfg } : {}) });
  return async (req, res) => {
    const body = (await readBody(req)) as Partial<AskReq>;
    const chat = body.chat ?? "";
    const title = body.title ?? "";
    const opts = body.options ?? [];
    const timeoutSec = body.timeoutSec ?? 600;
    if (!chat || !title || opts.length === 0) {
      json(res, 400, { ok: false, error: "missing chat / title / options" });
      return;
    }
    if (!cards.reachable(roomOf(chat))) {
      json(res, 503, { ok: false, error: "ws_disconnected" });
      return;
    }

    const { reqId, promise } = createPending({
      meta: { kind: "generic", createdAt: Date.now() },
      timeoutMs: timeoutSec * 1000,
    });

    // 截断由调用方做 (适配器默认口径是最宽的): 标题 26 / 副标题 480 / 按钮 10 —— 企微线上形态不变。
    const card: Card = {
      id: reqId,
      // 与审批卡同规: 绑到 tagged 会话的卡片标题带该会话的 emoji 徽标。
      title: TRUNC(`${tagBadge(chat)}${title}`, 26),
      ...(body.detail ? { subtitle: TRUNC(body.detail, 480) } : {}),
      buttons: opts.map((o) => ({ key: askKey(reqId, o.key), label: TRUNC(o.label, 10), tone: toneOf(o.style) })),
    };

    const sent = await cards.sendCard(roomOf(chat), card);
    if (!sent.ok) {
      log.error({ err: sent.reason }, "ask card send failed");
      resolvePending(reqId, "deny"); // free pending slot
      json(res, 502, { ok: false, error: `send: ${sent.reason ?? "unknown"}` });
      return;
    }

    try {
      // We piggyback on Decision union for typing; the actual click decoded via decodeAskKey
      // and resolved separately by the event listener below.
      const choice = (await promise) as unknown as string;
      json(res, 200, { ok: true, choice });
    } catch {
      json(res, 200, { ok: false, error: "timeout" });
    }
  };
};

/** /ask 卡的点击处理 (只认 `ASK|` 键; 别的卡的点击它不管)。过 approvers 闸 (cfg 必传 —— 缺了就等于闸没装): 不在名单的点击不生效、回一句拒绝。 */
export const makeAskActionHandler = ({ cards, log, cfg }: { cards: CardPort; log: Logger; cfg: Pick<Config, "approval"> }): ((a: CardAction) => Promise<void>) => {
  const guard = makeClickGuard(cfg, cards, log);
  return async (a) => {
    const decoded = decodeAskKey(a.key);
    if (!decoded) return;
    if (!(await guard(a))) return;
    // resolvePending coerces the value through Decision union; we abuse it for ask.
    const ok = resolvePending(decoded.reqId, decoded.choice as never);
    log.info({ ...decoded, ok }, "ask event resolved");
  };
};

/** 过渡期的接线: 从 WSClient 的 `event.template_card_event` 取点击 (适配器 cardActionOf 同时认 event_key 的两处嵌套位置) 交给 makeAskActionHandler。 */
export const installAskEventListener = (client: WSClient, log: Logger, cfg: Config, cards?: CardPort): void => {
  const act = makeAskActionHandler({ cards: cards ?? resolveCardPort({ client, log, cfg }), log, cfg });
  (client as unknown as { on: (ev: string, fn: (frame: Frame) => void) => void }).on("event.template_card_event", (frame) => {
    const a = cardActionOf(frame);
    if (a) void act(a).catch((e: unknown) => log.warn({ err: (e as Error).message }, "ask action handler failed"));
  });
};
