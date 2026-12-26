// 卡片出入口 + approvers 点击闸 (corps 阶段 2 · P2-cut-cards)。
//
// approval.ts / ask.ts 不再自己拼企微 template_card、不再碰 WSClient: 它们产出中立 `Card`, 经 `CardPort` 发出、改卡、回话。
// CardPort 是 Transport 里「卡片这一面」的最小子集, 以 room 为地址 (而不是 Addr) —— 发卡点手里只有 target key:
//   - 接线后 = `cardPortOfRegistry(registry)`: of(room) 选传输, 改卡 / 回话按点击带来的 transport id 找回那条传输;
//   - 接线前 (过渡) = `cardPortOfClient(client)`: 用 createWecomTransport 包现有 WSClient, 企微线上形态逐字不变。
//     接线完成后这条路随旧 patch 栈一起删。
import type { WSClient } from "@wecom/aibot-node-sdk";
import pino, { type Logger } from "pino";
import { parseNs } from "../shared/account-ns.js";
import { ConfigSchema, type Config } from "../shared/config.js";
import { approversOf } from "../shared/instance-policy.js";
import type { Addr, Card, CardAction, OutMsg, SendResult } from "../shared/transport.js";
import { reachable } from "./reach.js";
import type { TransportRegistry } from "./transports.js";
import { createWecomTransport, type RenderLimits } from "./transport/wecom/index.js";

export interface CardPort {
  /** 发卡到 room (target key 去掉 #slot 后的 room id)。asker = 帖子 room 里卡该改投谁的单聊 (缺省 = 传输自己记的提问者)。 */
  sendCard(room: string, c: Card, asker?: string): Promise<SendResult>;
  /** 用整张新卡替换点击所在的那张卡 (卡型可变); 超窗 / 不支持 = false, 不抛。 */
  updateCard(on: CardAction, c: Card): Promise<boolean>;
  /** 往 room 发一条文本 (前置说明 / 回执 / 失败提示)。 */
  send(room: string, m: OutMsg): Promise<SendResult>;
  /** 就地回一句: 点击所在的地址 (拒绝点击的可见反馈用); 点击没带地址 = ok:false。 */
  replyAt(on: CardAction, m: OutMsg): Promise<SendResult>;
  /** 此刻能不能往这个 room 发。 */
  reachable(room: string): boolean;
}

const noAddr: SendResult = { ok: false, reason: "no_addr", retryable: false };

export const cardPortOfRegistry = (reg: Pick<TransportRegistry, "of" | "byId" | "send" | "sendCard">): CardPort => ({
  sendCard: (room, c, asker) => reg.sendCard(room, c, asker),
  send: (room, m) => reg.send(room, m),
  updateCard: async (on, c) => (await reg.byId(on.transport, on.account)?.updateCard(on, c)) ?? false,
  replyAt: async (on, m) => {
    const t = reg.byId(on.transport, on.account);
    return t && on.addr ? t.send(on.addr, m) : noAddr;
  },
  reachable: (room) => reg.of(room)?.reachable(room) ?? false,
});

const NO_TRUNCATION: Partial<RenderLimits> = { titleMax: Infinity, subtitleMax: Infinity, buttonMax: Infinity };

const bareChat = (room: string): string => room.replace(/^(user|chat|group):/, "").split("#")[0] ?? "";

let fallbackCfg: Config | undefined;
const lazyCfg = (): Config => (fallbackCfg ??= ConfigSchema.parse({ bot: { botId: "-", secret: "-" } }));

/** 过渡期: 现有 WSClient 包成企微 Transport 的卡片面。
 *  - 适配器的「没连上就拒」关掉 (isConnected 恒真): 连接门由调用点先问的 `reachable` (reach.ts, 微信按自己的号判) 负责, 与改前同口径;
 *    真断线时 client.sendMessage 自己会抛, 照样落成 ok:false。
 *  - 适配器认不得的 room (微信 `chat:wx_…` 等, 它们的出站由改装过的 client 接) 退成按裸 chatid 的群地址, 与改前直接 sendMessage(裸 id) 同路。
 *  - 适配器一律不截 (与 mirror-bridge 的 MIRROR_CARD_LIMITS 同口径): 截断是调用方的事 —— 审批 / askq / ask 标题调用方先截 26、计划 / 确认 38、
 *    按钮 ask 10 / askq 终态 30; 批量卡标题今天不截 (带会话名, 可超 38), 适配器不能替它截。 */
export const cardPortOfClient = (client: WSClient, o: { cfg?: Config; log?: Logger } = {}): CardPort => {
  const open = new Proxy(client, {
    get: (t, k) => {
      if (k === "isConnected") return true;
      const v = Reflect.get(t, k, t) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  const t = createWecomTransport({ client: open, cfg: o.cfg ?? lazyCfg(), log: o.log ?? pino({ level: "silent" }), cardLimits: NO_TRUNCATION });
  const addrOf = (room: string): Addr => t.addrOf(room) ?? { kind: "group", chat: bareChat(room) };
  return {
    sendCard: (room, c, asker) => {
      const base = addrOf(room);
      return t.sendCard(t.cardTarget?.(base, asker) ?? base, c);
    },
    send: (room, m) => t.send(addrOf(room), m),
    updateCard: (on, c) => t.updateCard(on, c),
    replyAt: async (on, m) => (on.addr ? t.send(on.addr, m) : noAddr),
    reachable: (room) => reachable(client, room),
  };
};

/** 调用方给 cards 就用 cards, 只给 client 就包一层 (过渡期); 都没有 = 编程错误。 */
export const resolveCardPort = (o: { cards?: CardPort; client?: WSClient; cfg?: Config; log?: Logger }): CardPort => {
  if (o.cards) return o.cards;
  if (!o.client) throw new Error("card port: need `cards` (CardPort) or `client` (WSClient)");
  return cardPortOfClient(o.client, { ...(o.cfg ? { cfg: o.cfg } : {}), ...(o.log ? { log: o.log } : {}) });
};

// ── approvers 点击闸 ───────────────────────────────────────────────────────

/** 名单项 / 点击人 id → 带传输命名空间的规范形: 企微裸 userid、`user:x`、`wecom:x` 都是 `wecom:x`; `feishu:` / `slack:` / `weixin:` 原样。
 *  微信用户的 id 就是 chatId `wx_…` (weixin-port 与微信适配器的点击 actor 都是裸 chatId, 没有命名空间): 凡 `wx_` 开头一律归 `weixin:wx_…`,
 *  所以名单里写 `weixin:wx_x` / 裸 `wx_x` / `user:wx_x`, 点击人是裸 `wx_x` 都对得上; 微信一人一个 `chat:wx_x`, 它指的就是这个人, 也认。
 *  `#slot` 与副机器人后缀 `~bN` 剥掉; 其余 `chat:` / `topic:` 这类是发卡去处 (pickApprover 会拿 approvers[0] 当目的地), 不是人 → undefined。 */
export const principalOf = (s: string): string | undefined => {
  const v = (s.trim().split("#")[0] ?? "").replace(/~b\d+$/, "");
  // 命名账号 (`feishu@sales:ou_x`) 带账号段, 原样是规范形 —— 老 `feishu:ou_x` 与它不是同一个人 (open_id 是应用级的)。
  const named = parseNs(v);
  if (named?.rest) {
    // 命名企微与默认 bot 对称: `wecom@b2:user:x` = 人 `wecom@b2:x` (点击人就是这个形); `wecom@b2:chat:…` 是发卡去处不是人。
    if (named.kind === "wecom") return named.rest.startsWith("chat:") ? undefined : named.rest.startsWith("user:") ? `${v.slice(0, v.length - named.rest.length)}${named.rest.slice(5)}` : v;
    return v;
  }
  const m = /^([a-z]+):(.+)$/.exec(v);
  const [ns, id] = m ? [m[1]!, m[2]!] : ["", v];
  if (!id) return undefined;
  if (ns === "feishu" || ns === "slack" || ns === "weixin") return `${ns}:${id}`;
  if (ns === "" || ns === "wecom" || ns === "user") return id.startsWith("wx_") ? `weixin:${id}` : `wecom:${id}`;
  return ns === "chat" && id.startsWith("wx_") ? `weixin:${id}` : undefined;
};

/** 配了名单才拦: 名单里一个「人」都没有 (空 / 只有群目的地) = 不限, 与今天一致。 */
export const approverAllowed = (approvers: readonly string[], actor: string): boolean => {
  const allow = approvers.flatMap((a) => principalOf(a) ?? []);
  const who = principalOf(actor);
  return allow.length === 0 || (who !== undefined && allow.includes(who));
};

const NOTICE_TTL_MS = 30_000;
const NOTICE_CAP = 200;

/** 点击闸: 通过 = true; 不在名单 = 点击不生效 (调用方直接 return, 卡不变), 并往点击所在的地址回一句可见的拒绝
 *  (同卡同人 30s 只回一次, 免得连点刷屏)。名单每次现读 (热配置)。 */
export const makeClickGuard = (
  cfg: Pick<Config, "approval"> & { transports?: Config["transports"] }, cards: Pick<CardPort, "replyAt">, log: Logger, now: () => number = Date.now,
): ((a: CardAction) => Promise<boolean>) => {
  const told = new Map<string, number>();
  return async (a) => {
    // 名单按点击来自的实例取 (实例 approvers, 缺省回落全局): 企微 / 微信没有实例配置 = 全局。
    if (approverAllowed(approversOf(cfg, a.transport, a.account), a.actor)) return true;
    log.warn({ actor: a.actor, card: a.card, key: a.key, transport: a.transport }, "card click rejected: actor not in approval.approvers");
    const t = now();
    const k = `${a.card}|${a.actor}`;
    if ((told.get(k) ?? -Infinity) + NOTICE_TTL_MS <= t) {
      if (told.size >= NOTICE_CAP) for (const [key, at] of told) if (at + NOTICE_TTL_MS <= t) told.delete(key);
      told.set(k, t);
      await cards.replyAt(a, { md: `⛔ ${a.actor || "这位用户"} 不在审批人名单 (approval.approvers) 里, 点击没有生效, 卡片保持原样。` }).catch(() => undefined);
    }
    return false;
  };
};
