// /status 里「各端点连没连上」的读数 (纯函数): registry.status() 的键是 instanceKey (默认实例 = 种类本身,
// 命名账号 = `feishu#sales`), 这里拆成 kind / account, 并标出「没配」的端点 (企微没填凭据 / 微信没开) —— 没配的不算断线。
import { DEFAULT_ACCOUNT, parseInstanceKey } from "./account-ns.js";
import type { TransportStatus } from "./transport.js";

export interface EndpointView {
  kind: string;
  account: string;
  /** false = 配置里没接这个端点 (企微没填 botId / secret, 微信 weixin.enabled=false); 此时 up 恒为 false, 不是故障。 */
  configured: boolean;
  up: boolean;
}

/** 企微长连接已进终态 (被停 / 认证失败 / 被踢下线): 不会再自己回来。命名实例据此让出同群主人位、出站立即失败、切网不再重连。 */
export const isTerminalWsPhase = (phase: string | undefined): boolean => phase === "stopped" || phase === "failed" || phase === "kicked";

export interface EndpointSwitches { wecom: boolean; weixin: boolean }

export const endpointViews = (
  status: Readonly<Record<string, TransportStatus>>,
  on: EndpointSwitches,
): Record<string, EndpointView> =>
  Object.fromEntries(
    Object.entries(status).map(([key, st]) => {
      const { kind, account } = parseInstanceKey(key);
      // 命名企微 bot 能出现在 registry 里就是配了凭据 (schema 要求 botId / secret 非空); 「没填」只可能是默认 bot
      const configured = kind === "wecom" && account === DEFAULT_ACCOUNT ? on.wecom : kind === "weixin" ? on.weixin : true;
      return [key, { kind, account, configured, up: configured && st.up }] as const;
    }),
  );

/** 一行一个端点, 给 `corps status` / 启动日志用: `feishu#sales  up` / `wecom  未配置`。 */
export const endpointLines = (views: Readonly<Record<string, EndpointView>>): string[] =>
  Object.entries(views).map(([key, v]) => `${key}  ${!v.configured ? "未配置" : v.up ? "已连接" : "未连接"}`);
