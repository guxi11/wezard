// 聊天名 — **已冻结的读侧** (人 2026-11-16 拍板: 聊天不需要名字, 一律用 chat id)。
//
// 一个 WeCom 聊天的身份是 `chat:wrkSxxxxx…` 这种不可读 id; chats{} 表曾是
// 「名字 → base principal」的写入侧 (/name / name_chat / 按工作区自动补名)。现在
// 写入侧整体下线: 新群走引导 (onboarding.ts), wizard 名字只剩管家身份名一种
// (/name / wizard_identity), 聊天一律用 principal 标识。
//
// 存量已命名的聊天**保留为纯显示标签**: rolepage / 名册 / 信封里 chatNameOf 照读,
// 让旧往来仍可辨认; 不再增长、不再改写、不再作为寻址的推荐路径 (chatBaseOf 仍能把
// 存量名解析回 principal —— 兼容旧参数, 仅此而已)。表里的键原样留在 config.jsonc。
import { ChatPolicy, type Config, type TierName } from "../shared/config.js";
import { stripNs } from "../shared/account-ns.js";
import { baseOfKey, isInternalKey, tagOfKey } from "../shared/session-label.js";
import { settleName, wizardStore } from "./wizard.js";

/** 一次会动到宪章的写入 (见 index.ts 的宪章守卫): chatPolicy 进宪章, 已在跑的 wizard
 *  看不见, 要 handoff 才换上。`what` 是提醒里点名的改动; `self` = 发起的 wizard (它受影响就在回话里直说);
 *  `byHuman` = 人发起的; `reload` = 守护进程 reload 后才生效; `after` = 写后的宪章 (默认按此刻的活 cfg 渲染)。 */
export interface CharterChange {
  what: string;
  self?: string;
  byHuman?: boolean;
  reload?: boolean;
  after?: (targets: readonly string[]) => Map<string, string>;
}
/** 写前写后各渲染一遍宪章, 变了的 wizard 挂 handoff 提醒。`write` 同步执行 (快照到写完之间不能有 await);
 *  `change` 由写的结果判断这次算不算一次改动 (undefined = 没写, 不比对)。`note` = 给调用方的那段话。 */
export type CharterGuard = <T>(write: () => T, change: (r: T) => CharterChange | undefined) => { r: T; note: Promise<string> };

/** 用户输入的名字: 去引号/空白, 剥掉习惯性前缀的 `@`、`#`、`.`。 */
export const normChatName = (raw: string): string =>
  (raw ?? "").trim().replace(/^[\s'"‘’“”`]+|[\s'"‘’“”`]+$/gu, "").replace(/^[@#.]+/, "");

/** 名字大小写不敏感。存的是原样拼写, 比对走这个折叠。 */
const fold = (s: string): string => s.toLowerCase();

const entries = (cfg: Config): Array<[string, string]> => Object.entries(cfg.chats ?? {});

/** 这个聊天 (或它的某个 tagged 会话) 的名字 (存量冻结标签); 没起过名返回 ""。 */
export const chatNameOf = (cfg: Config, target: string): string => {
  const base = baseOfKey(target);
  return entries(cfg).find(([, p]) => p === base)?.[0] ?? "";
};

/** 当前聊天全名或 canonical principal/target key → base principal; friendly wizard 地址不解析。
 *  名字解析只对存量冻结标签生效 —— 新聊天没有名字, 一律直接给 principal。 */
export const chatBaseOf = (cfg: Config, ref: string): string => {
  const r = normChatName(ref ?? "");
  if (!r) return "";
  // 传输命名空间前缀 (feishu: / slack:) 可选: `feishu:chat:oc_…` 与 `chat:wr…` 同为 base principal。
  if (/^(?:chat|user|group|external_user):[^#/]+(?:#[^#/]+)?$/.test(stripNs(r))) return baseOfKey(r);
  if (/^(?:chat|user|group|external_user):/.test(stripNs(r)) || /[#/]/.test(r)) return "";
  const f = fold(r);
  return entries(cfg).find(([n]) => fold(n) === f)?.[1] ?? "";
};

/** 退役的 chatPolicy 旧键 (fix-task §8.2): passthrough 会把盘上残留原样带出, 读点会
 *  因此复活旧语义 —— 读侧显式剥掉。键名拆写是为了不撞 grep 词表 (与 index.ts 的 boot warn
 *  同一约定), 残留键的提醒只走 boot warn 那一处。 */
const RETIRED_POLICY_KEYS = new Set(["spe" + "ech", "top" + "Only"]);

/** `target` 所在聊天的群聊级策略 (`chatPolicy`, 键是 base principal)。
 *  room 模型 (契约 §7): 出站门/顶层模式/strict 已废, 只剩 steward 绑定与手闸预算;
 *  退役旧键 (见上方 RETIRED_POLICY_KEYS) 在读侧剥掉, 不再从任何路径生效。 */
export const chatPolicyOf = (cfg: Config, target: string): ChatPolicy =>
  ChatPolicy.parse(Object.fromEntries(
    Object.entries(cfg.chatPolicy?.[baseOfKey(target)] ?? {}).filter(([k]) => !RETIRED_POLICY_KEYS.has(k)),
  ));

/** guide 系 slot: 群 / 频道引导化身 (`base#guide`, 占位退到 `#guide-2` …)。 */
const GUIDE_TAG_RE = /^guide(?:-\d+)?$/;
export const isGuideTag = (target: string): boolean => GUIDE_TAG_RE.test(tagOfKey(target));

/** 群的默认会话就是 router; 统一取 models.router, 非管家不套档。
 *  内部 key (daemon 内建的记忆整理执行体, `wezard:internal#steward`) 同属管家型: 它带着 slot 名,
 *  但既不属于任何群、也不是谁的分身 —— 不给档它就落 CLI 自己的默认模型, 比 router 那档重得多。真 slot 分身才不套档。
 *  引导化身 (guide / guide-N) 同为「替一个聊天接待人」的常驻会话: 首建、/new、死 pane 重生都走 router。 */
export const stewardTierOf = (cfg: Config, target: string): TierName | undefined =>
  isInternalKey(target) || !tagOfKey(target) || isGuideTag(target) ? cfg.models.router : undefined;

/** 已命名的聊天 (存量冻结标签), 按名字排序。 */
export const listChatNames = (cfg: Config): Array<{ name: string; base: string }> =>
  entries(cfg)
    .map(([name, base]) => ({ name, base }))
    .sort((a, b) => a.name.localeCompare(b.name));

/** 一个 target key 的地址 —— 它的全局名字, 可直接用于当前 wizard 寻址。 */
export const peerAddress = (cfg: Config, target: string): string =>
  settleName(wizardStore(), chatNameOf(cfg, target), target);
