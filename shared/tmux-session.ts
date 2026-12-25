// tmux 主 session 的名字: 「写」用现行值, 「认」(这块 pane 是不是我们的) 在用户没显式写 `wrc.tmuxPrefix` 时连旧代名一起认。
//
// 品牌改名 (wezard → agentteam → corps) 把 tmuxPrefix 的缺省值一起改了, 而升级用户的 pane 都还住在旧名的 session 里:
// 孤儿清扫 / 僵尸 pane 回收 / reveal 只认 `session === prefix` 的话, 就再也看不见它们, 新 wizard 另开一个现行名的 session。
// 所以 schema 里 tmuxPrefix 不再带 `.default` —— 「没写」本身就是信息 (zod 的 default 一落地就分不出显式写的与缺省的):
//   · 没写   : 写 (新建 session / 暖 session / usage session) = BRAND; 认 = BRANDS 全部 (现行 + 两代旧名);
//   · 显式写 : 写与认都是它, 精确匹配 (用户自己起的名字, 不许顺带认别的)。
// 品牌名表只来自 shared/brand-ids.ts。
import { BRAND, BRANDS } from "./brand-ids.js";

export interface TmuxPrefixCfg { wrc: { tmuxPrefix?: string | undefined } }

/** 新建 session 用的名字 (主 session; 暖 / usage 在它后面加 `-warm` / `-usage`)。 */
export const tmuxSessionOf = (cfg: TmuxPrefixCfg): string => cfg.wrc.tmuxPrefix?.trim() || BRAND;

/** 哪些 session 名算「我们的主 session」: 显式写了 = 只它; 没写 = 现行名 + 旧代名。 */
export const tmuxSessionsOurs = (cfg: TmuxPrefixCfg): readonly string[] =>
  cfg.wrc.tmuxPrefix?.trim() ? [cfg.wrc.tmuxPrefix.trim()] : BRANDS;

export const isOurTmuxSession = (cfg: TmuxPrefixCfg, session: string): boolean => tmuxSessionsOurs(cfg).includes(session);
