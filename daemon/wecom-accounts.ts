// 命名企微 bot (transports.accounts.<名> = {kind:"wecom", botId, secret}): 每个 bot 一条独立长连接 (一个 WSClient) + 一个适配器实例。
// 契约见 docs/evolve/multi-account-wecom-phase2.md。默认 bot (顶层 `bot`) 仍由 index.ts 直接起 (全局补丁栈 / fatal → exit 的老语义不动)。
//
// 与默认 bot 的两处本质区别:
//  - **认证失败 / 重连耗尽只摘本实例**: 默认 bot 的 `ws.ready` reject = daemon 没有企微 = fatalExit; 命名 bot 起不来不该拖死别的 bot / 飞书 / 微信, 只记一行并停掉自己。
//  - 不装补丁栈 (频道 / response-tracker / weixin-port 都是按默认 client 装的): 出站的 footer / 空消息 gate / 记账由 registry 中间件统一覆盖,
//    入站走 registry sink → 翻成同形帧 → 同一套 gate / route。
import type { Logger } from "pino";
import { DEFAULT_ACCOUNT, instanceKey } from "../shared/account-ns.js";
import type { Config } from "../shared/config.js";
import type { InboundSink, Transport } from "../shared/transport.js";
import { isTerminalWsPhase } from "../shared/transport-view.js";
import type { TransportRegistry } from "./transports.js";
import { createWecomTransport } from "./transport/wecom/index.js";
import { startWs as realStartWs, type DaemonWs } from "./ws.js";

export interface WecomAcctCfg { botId: string; secret: string; websocketUrl: string }
export interface NamedWecomPlan {
  /** 能起的命名实例 (账号名 → 凭据)。 */
  accounts: Array<[string, WecomAcctCfg]>;
  /** 起不来的 (账号名 → 原因): 只记日志, 不拖垮 daemon。 */
  rejected: Array<[string, string]>;
}

/** 配置里的命名企微 bot: 同一个 botId 只能有一条活跃连接 (服务端踢旧连接, SDK 被踢后不再重连), 所以 botId 与默认 bot / 先配置的命名 bot 重复的整条拒掉。 */
export const planNamedWecom = (cfg: Pick<Config, "bot" | "transports">): NamedWecomPlan => {
  // botId 比较前 trim (与 init-plan 同口径): 两处写法只差首尾空白的也是同一个 bot。
  const seen = new Map<string, string>(cfg.bot.botId.trim() ? [[cfg.bot.botId.trim(), "default"]] : []);
  const plan: NamedWecomPlan = { accounts: [], rejected: [] };
  for (const [name, a] of Object.entries(cfg.transports.accounts)) {
    if (a.kind !== "wecom") continue;
    const dup = seen.get(a.botId.trim());
    if (dup) { plan.rejected.push([name, `botId 与账号 ${dup} 重复 (同一个 bot 两处连接会互相踢下线)`]); continue; }
    seen.set(a.botId.trim(), name);
    plan.accounts.push([name, { botId: a.botId, secret: a.secret, websocketUrl: a.websocketUrl }]);
  }
  return plan;
};

export interface NamedWecom { account: string; transport: Transport; ws: DaemonWs }

export interface NamedWecomDeps {
  cfg: Config;
  log: Logger;
  /** 测试注入 fake (缺省 = 真 startWs)。 */
  startWs?: (bot: Config["bot"], log: Logger) => DaemonWs;
  cardLimits?: Parameters<typeof createWecomTransport>[0]["cardLimits"];
}

/** 起一个命名企微实例: 建它自己的长连接 + 适配器。ready 的拒绝**吞掉**并记日志 (没人 await 它, 不吞会是 unhandled rejection 把整个 daemon 带走)。 */
export const createNamedWecom = (account: string, bot: WecomAcctCfg, d: NamedWecomDeps): NamedWecom => {
  const log = d.log.child({ account });
  const ws = (d.startWs ?? realStartWs)({ botId: bot.botId, secret: bot.secret, websocketUrl: bot.websocketUrl }, log.child({ mod: "ws" }));
  ws.ready.catch((e: Error) => log.error({ err: e.message }, "wecom account WS fatal — 只摘这个实例, daemon 与其它 bot 不受影响"));
  const transport = createWecomTransport({
    client: ws.client, cfg: d.cfg, log, ws, account, botId: bot.botId,
    ...(d.cardLimits ? { cardLimits: d.cardLimits } : {}),
  });
  return { account, transport, ws };
};

/** 切网后原地重建命名实例的连接 —— 已进终态的 (停 / 认证失败 / 被踢) 跳过: 再 connect 只会反复认证失败刷日志, 被踢的还会把对端踢下线, 摘掉的实例甚至会成为不收消息的空连接。返回重连了几条。 */
export const reconnectLive = (wss: readonly Pick<DaemonWs, "status" | "reconnect">[], reason: string): number =>
  wss.filter((w) => !isTerminalWsPhase(w.status().phase)).map((w) => w.reconnect(reason)).length;

/** 命名企微实例的 lifecycle fatal (认证失败 / 重连耗尽) → 停掉**该实例** (释放连接与订阅), 其余一概不碰。别的实例 / 默认 bot 的 fatal 不归这里管。 */
export const detachOnFatal = (registry: Pick<TransportRegistry, "byKey">, log: Logger): InboundSink["lifecycle"] => (e) => {
  if (e.state !== "fatal" || e.transport !== "wecom" || !e.account || e.account === DEFAULT_ACCOUNT) return;
  const t = registry.byKey(instanceKey(e.transport, e.account));
  log.error({ transport: e.transport, account: e.account, reason: e.reason }, "wecom account detached (fatal) — 其余传输照常");
  void t?.stop().catch((err: unknown) => log.warn({ account: e.account, err: (err as Error).message }, "wecom account stop failed"));
};
