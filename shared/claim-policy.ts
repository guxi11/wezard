// 首次授权暗号的纯判定 (契约 docs/claim.md)。IO (盘 / 日志 / 回执) 在 daemon/claim.ts。
//
// 一条暗号只属于一个接入层实例 (instanceKey: `wecom` / `weixin` / `feishu` / `slack` / `feishu#sales`):
// 谁发出它, 谁就进**这个实例**的名单, 别的实例一概不受影响 —— 飞书暗号开不了企微的门, 默认飞书的暗号也开不了 `feishu@sales`。
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { DEFAULT_ACCOUNT, instanceKey, isNamespaced, parseNs, type NsKind } from "./account-ns.js";
import type { Config } from "./config.js";
import type { JsoncPatch } from "./config-writer.js";
import { instanceCfgOf } from "./instance-policy.js";
import type { TransportId } from "./transport.js";

type ClaimCfg = Pick<Config, "wrc" | "defaultChat" | "claim"> & { transports?: Config["transports"] };

/** 发暗号的人: 哪个实例收到的、是不是单聊、他是谁 (带前缀的规范 id)、这段对话的 room id。 */
export interface ClaimWho {
  transport: TransportId;
  /** 缺 / default = 默认账号。 */
  account?: string;
  isDm: boolean;
  /** 规范人 id: 企微 `user:x` / 飞书 `feishu:ou_x` / 命名账号 `feishu@sales:ou_x`。写进 allowFrom 的就是它。 */
  sender: string;
  /** 这段对话 (单聊 room) 的 principal: 写成默认会话。 */
  chat: string;
}

export const claimKeyOf = (w: Pick<ClaimWho, "transport" | "account">): string => instanceKey(w.transport, w.account);

/** 这个实例的名单里已经有人了吗 (= 首次授权已发生)。企微 / 微信共用全局老名单里的无前缀项; 飞书 / Slack 看带自己前缀的项 (全局 ∪ 实例); `all` 对谁都算有人。 */
export const instanceHasPeople = (cfg: Pick<Config, "wrc"> & { transports?: Config["transports"] }, kind: string, account?: string): boolean => {
  const acct = !account ? DEFAULT_ACCOUNT : account;
  const mine = (p: string): boolean => {
    if (p === "all") return true;
    if (kind === "feishu" || kind === "slack") {
      const ns = parseNs(p);
      return !!ns && ns.kind === (kind as NsKind) && ns.account === acct;
    }
    return !isNamespaced(p);
  };
  const own = (kind === "feishu" || kind === "slack") ? (instanceCfgOf(cfg, kind, acct)?.allowFrom ?? []) : [];
  return [...cfg.wrc.allowFrom, ...own].some(mine);
};

/** 单聊才认暗号: 群里贴暗号 = 全群都看见了, 且 principal 会是整个群。微信只有一对一, 本身就是单聊。 */
export const claimEligible = (w: ClaimWho): boolean => w.isDm || w.transport === "weixin";

export const hashPhrase = (s: string): string => createHash("sha256").update(s.trim()).digest("hex");

/** 精确匹配 (去首尾空白), 定长摘要比较。 */
export const phraseMatches = (text: string, phrase: string): boolean =>
  timingSafeEqual(createHash("sha256").update(text.trim()).digest(), createHash("sha256").update(phrase.trim()).digest());

/** 随机暗号: 128 bit, 人能照抄 (小写 + 数字, 分段)。 */
export const newPhrase = (rand: (n: number) => Buffer = randomBytes): string => {
  const hex = rand(16).toString("hex");
  return `claim-${hex.slice(0, 8)}-${hex.slice(8, 16)}-${hex.slice(16, 24)}-${hex.slice(24, 32)}`;
};

/** 配置里的暗号是否此刻有效: 配了、没被用过 (摘要不同 = 换了新暗号 = 重新生效)、且 (实例没人 || 显式允许非空时仍可用)。 */
export const configPhraseArmed = (cfg: ClaimCfg, w: Pick<ClaimWho, "transport" | "account">, consumedHash: string | undefined): string | undefined => {
  const phrase = cfg.claim.phrases[claimKeyOf(w)];
  if (!phrase) return undefined;
  if (consumedHash === hashPhrase(phrase)) return undefined;
  return cfg.claim.allowWhenNonEmpty || !instanceHasPeople(cfg, w.transport, w.account) ? phrase : undefined;
};

/** 认领要落的盘 (jsonc 补丁) —— 纯函数; `apply` 再把同样的改动写进内存 cfg。
 *  企微 / 微信: 全局 wrc.allowFrom (企微同时覆盖全局 defaultChat, 微信只在它还空时补); 飞书 / Slack: 只写**本实例**的 allowFrom / defaultChat,
 *  全局 defaultChat 空着才顺手补一个 (别的地方没有更具体去向时有处可去)。 */
export interface ClaimPlan { patches: readonly JsoncPatch[]; apply: (cfg: ClaimCfg) => void }

export const planClaim = (cfg: ClaimCfg, w: ClaimWho): ClaimPlan => {
  const named = w.account && w.account !== DEFAULT_ACCOUNT ? w.account : undefined;
  const foreign = w.transport === "feishu" || w.transport === "slack";
  const base: Array<string | number> = foreign ? (named ? ["transports", "accounts", named] : ["transports", w.transport]) : [];
  const instAllow = instanceCfgOf(cfg, w.transport, named)?.allowFrom ?? [];
  const allowPath = foreign ? [...base, "allowFrom"] : ["wrc", "allowFrom"];
  const curAllow = foreign ? instAllow : cfg.wrc.allowFrom;
  const nextAllow = curAllow.includes(w.sender) ? [...curAllow] : [...curAllow, w.sender];
  const setGlobalChat = w.transport === "wecom" || !cfg.defaultChat;
  const patches: JsoncPatch[] = [
    { path: allowPath, value: nextAllow },
    ...(foreign ? [{ path: [...base, "defaultChat"], value: w.chat }] : []),
    ...(setGlobalChat ? [{ path: ["defaultChat"], value: w.chat }] : []),
  ];
  const apply = (c: ClaimCfg): void => {
    if (foreign) {
      const inst = instanceCfgOf(c, w.transport, named);
      if (inst) { inst.allowFrom = [...(inst.allowFrom ?? []).filter((p) => p !== w.sender), w.sender]; inst.defaultChat = w.chat; }
    } else if (!c.wrc.allowFrom.includes(w.sender)) c.wrc.allowFrom.push(w.sender);
    if (setGlobalChat) c.defaultChat = w.chat;
  };
  return { patches, apply };
};
