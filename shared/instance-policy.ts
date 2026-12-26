// 多账号实例的准入与发卡策略 (纯函数, 契约 docs/evolve/multi-account-transport.md §3)。
// 「实例」= (kind, account): 默认实例的配置在 transports.feishu|slack, 命名实例在 transports.accounts.<name>。
// 企微 / 微信没有实例配置, 一律回落全局。
import { DEFAULT_ACCOUNT } from "./account-ns.js";
import type { Config } from "./config.js";

/** 局部配置 (测试 / 老调用方只带部分节) 也行: transports 缺省 = 没有实例配置。 */
type WithTransports = { transports?: Config["transports"] };
type PolicyCfg = Pick<Config, "approval" | "defaultChat" | "wrc"> & WithTransports;
type InstancePolicy = { approvers?: string[]; allowFrom?: string[]; defaultChat?: string };

/** 该实例自己的策略节; 没配 (或企微 / 微信) = undefined。 */
export const instanceCfgOf = (cfg: WithTransports, kind: string, account: string = DEFAULT_ACCOUNT): InstancePolicy | undefined => {
  // 局部配置 (测试 / 老调用方只带部分节) 也不抛: transports 缺省 = 没有实例配置。
  if (account && account !== DEFAULT_ACCOUNT) {
    const a = cfg.transports?.accounts?.[account];
    return a && a.kind === kind ? a : undefined;
  }
  return kind === "feishu" ? cfg.transports?.feishu : kind === "slack" ? cfg.transports?.slack : undefined;
};

/** 准入名单 = 全局 wrc.allowFrom ∪ 该实例 allowFrom。值各带自己的前缀, 全局里的老 `feishu:ou_x` 不会放行 `feishu@sales:ou_x`。 */
export const allowFromOf = (cfg: Pick<Config, "wrc"> & WithTransports, kind: string, account?: string): string[] =>
  [...new Set([...cfg.wrc.allowFrom, ...(instanceCfgOf(cfg, kind, account)?.allowFrom ?? [])])];

/** 审批 / 提问卡的点击名单: 实例 approvers, 缺省 (没写这个键) 回落全局 approval.approvers。写了 `[]` = 该实例不限 (与全局「空 = 不限」同义)。 */
export const approversOf = (cfg: Pick<Config, "approval"> & WithTransports, kind: string, account?: string): readonly string[] =>
  instanceCfgOf(cfg, kind, account)?.approvers ?? cfg.approval.approvers;

/** 没有镜像会话时卡片的去处: 名单第一项, 再是该实例自己的 defaultChat (暗号认领写的), 再不行全局 defaultChat。 */
export const approverDestOf = (cfg: PolicyCfg, kind?: string, account?: string): string | undefined =>
  approversOf(cfg, kind ?? "", account)[0] || instanceCfgOf(cfg, kind ?? "", account)?.defaultChat || cfg.defaultChat || undefined;
