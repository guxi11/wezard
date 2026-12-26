// 首次授权暗号 (bootstrap claim)。每个接入层实例各一条一次性暗号 (契约 docs/claim.md): 该实例上第一个在**单聊**里发出
// 暗号的人 → 写进该实例的 allowFrom 并设为该实例的 defaultChat; 暗号用后失效 (摘要落 <stateDir>/claim-state.json, 重启也不复活)。
//
// 暗号两个来源, 都按实例键 (instanceKey) 区分, 永不跨实例:
//  - 运行时: `corps init` 经 POST /claim/start 武装 (限时, 不看名单是否为空 —— 是人显式要求的);
//  - 配置:   claim.phrases.<实例键> (没写的, 名单为空的实例首次启动随机生成, 写进 secrets.json)。名单非空后默认失效 (claim.allowWhenNonEmpty)。
// 「谁先来谁拿准入」(autoFirstDm) 默认关: shouldAutoClaim 只是它的纯判定, 调用方还要看 cfg.claim.autoFirstDm。
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WSClient } from "@wecom/aibot-node-sdk";
import type { Logger } from "pino";
import { DEFAULT_ACCOUNT, parseInstanceKey } from "../shared/account-ns.js";
import { claimEligible, claimKeyOf, configPhraseArmed, hashPhrase, instanceHasPeople, newPhrase, phraseMatches, planClaim, type ClaimWho } from "../shared/claim-policy.js";
import { secretsPath, type Config } from "../shared/config.js";
import { patchJsonc } from "../shared/config-writer.js";
import { expandHome } from "../shared/paths.js";
import { json, readBody, type Handler } from "./http.js";

interface RuntimeClaim {
  phrase: string;
  expiresAt: number;
  claimed?: { principal: string; at: number };
}
interface Consumed { h: string; by: string; at: number }

export interface ClaimHit {
  key: string;
  source: "runtime" | "config";
  who: ClaimWho;
  /** 被用掉的暗号摘要 (落 claim-state.json, 同一条暗号不会再认)。 */
  hash: string;
}

export interface ClaimGuard {
  /** 这条人话是不是某个实例的暗号: 是 → 立刻在内存里标成已用 (并发的第二个人拿不到) 并返回; 要 commit 落盘, 失败 release。 */
  consume(text: string, who: ClaimWho): ClaimHit | undefined;
  /** 写 config (allowFrom / defaultChat) + 已用记录, 然后改内存 cfg。抛错 = 什么都没生效, 调用方 release。 */
  commit(hit: ClaimHit, sourcePath: string): void;
  release(hit: ClaimHit): void;
  /** 武装运行时暗号 (corps init)。 */
  arm(key: string, phrase: string, ttlSec: number): void;
  status(key?: string): { armed: boolean; expired: boolean; claimed: { principal: string; at: number } | null };
  reset(key?: string): void;
  /** 启动时: 名单为空且没配暗号、也没用过的实例各生成一条, 写进 secrets.json。返回新生成的 (实例键 → 暗号) 供启动日志。 */
  ensurePhrases(instances: ReadonlyArray<{ transport: ClaimWho["transport"]; account?: string }>): Record<string, string>;
  /** 此刻对该实例有效的暗号来源 (给日志 / status; 不含暗号本身)。 */
  armedKeys(): string[];
}

export const claimStatePath = (cfg: Pick<Config, "daemon">): string => join(expandHome(cfg.daemon.stateDir), "claim-state.json");

const readConsumed = (file: string): Record<string, Consumed> => {
  try { return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, Consumed>) : {}; } catch { return {}; }
};
const writeConsumed = (file: string, v: Record<string, Consumed>): void => {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(v, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
};

export const createClaimGuard = (
  cfg: Config,
  opts: { stateFile?: string; secretsFile?: string; now?: () => number; rand?: (n: number) => Buffer } = {},
): ClaimGuard => {
  const now = opts.now ?? Date.now;
  const stateFile = opts.stateFile ?? claimStatePath(cfg);
  const secretsFile = opts.secretsFile ?? secretsPath();
  const runtime = new Map<string, RuntimeClaim>();
  const consumed: Record<string, Consumed> = readConsumed(stateFile);
  /** 内存里已被某条 in-flight 认领占住的实例 (consume → commit/release 之间)。 */
  const inflight = new Set<string>();

  const runtimeActive = (key: string): RuntimeClaim | undefined => {
    const r = runtime.get(key);
    return r && !r.claimed && r.expiresAt > now() ? r : undefined;
  };

  return {
    consume(text, who) {
      if (!claimEligible(who)) return undefined;
      const key = claimKeyOf(who);
      if (inflight.has(key)) return undefined;
      const rt = runtimeActive(key);
      if (rt && phraseMatches(text, rt.phrase)) {
        inflight.add(key);
        rt.claimed = { principal: who.chat, at: now() };
        return { key, source: "runtime", who, hash: hashPhrase(rt.phrase) };
      }
      const phrase = configPhraseArmed(cfg, who, consumed[key]?.h);
      if (phrase && phraseMatches(text, phrase)) {
        inflight.add(key);
        return { key, source: "config", who, hash: hashPhrase(phrase) };
      }
      return undefined;
    },
    commit(hit, sourcePath) {
      const plan = planClaim(cfg, hit.who);
      patchJsonc(sourcePath, [...plan.patches]);
      plan.apply(cfg);
      consumed[hit.key] = { h: hit.hash, by: hit.who.sender, at: now() };
      try { writeConsumed(stateFile, consumed); } catch {
        // 名单已写好 (实例非空 → 配置暗号自然失效); 记不下「已用」只影响 allowWhenNonEmpty 下的重放, 不回滚准入。
      }
      inflight.delete(hit.key);
    },
    release(hit) {
      inflight.delete(hit.key);
      if (hit.source === "runtime") { const r = runtime.get(hit.key); if (r) delete r.claimed; }
    },
    arm(key, phrase, ttlSec) { runtime.set(key, { phrase, expiresAt: now() + ttlSec * 1000 }); },
    status(key = "wecom") {
      const r = runtime.get(key);
      return { armed: !!runtimeActive(key), expired: !!r && !r.claimed && r.expiresAt <= now(), claimed: r?.claimed ?? null };
    },
    reset(key) { if (key) runtime.delete(key); else runtime.clear(); },
    ensurePhrases(instances) {
      const made: Record<string, string> = {};
      for (const inst of instances) {
        const key = claimKeyOf(inst);
        if (cfg.claim.phrases[key] || consumed[key] || instanceHasPeople(cfg, inst.transport, inst.account)) continue;
        const phrase = newPhrase(opts.rand);
        try {
          patchJsonc(secretsFile, [{ path: ["claim", "phrases", key], value: phrase }]);
          try { chmodSync(secretsFile, 0o600); } catch { /* 非 posix 文件系统: 尽力 */ }
        } catch { continue; } // 写不进 secrets = 不武装 (不能只在内存里有一条没人知道的暗号, 也不能把它写进可能入库的主配置)
        cfg.claim.phrases[key] = phrase;
        made[key] = phrase;
      }
      return made;
    },
    armedKeys() {
      const keys = new Set<string>([...runtime.keys()].filter((k) => !!runtimeActive(k)));
      for (const k of Object.keys(cfg.claim.phrases)) {
        const { kind, account } = parseInstanceKey(k);
        if (configPhraseArmed(cfg, { transport: kind as ClaimWho["transport"], account }, consumed[k]?.h)) keys.add(k);
      }
      return [...keys].sort();
    },
  };
};

const principalChatId = (p: string): string => {
  const i = p.indexOf(":");
  return i >= 0 ? p.slice(i + 1) : p;
};

/** 不经暗号的认领 (autoFirstDm 旧行为): 与暗号认领同一份落盘计划, 但不记「已用」。抛错 = 没生效。 */
export const persistClaim = (cfg: Config, sourcePath: string, who: ClaimWho): void => {
  const plan = planClaim(cfg, who);
  patchJsonc(sourcePath, [...plan.patches]);
  plan.apply(cfg);
};

/** 实例键: 缺 transport = 企微默认实例 (corps init 的老调用形状)。 */
const keyOfBody = (b: Partial<{ transport: string; account: string }>): string =>
  claimKeyOf({ transport: (b.transport || "wecom") as ClaimWho["transport"], account: b.account || DEFAULT_ACCOUNT });

interface Deps { guard: ClaimGuard; log: Logger }

export const makeClaimStartHandler = ({ guard, log }: Deps): Handler => {
  return async (req, res) => {
    const body = (await readBody(req)) as Partial<{ phrase: string; ttlSec: number; transport: string; account: string }>;
    const phrase = (body.phrase ?? "").trim();
    const ttlSec = Math.max(30, Math.min(body.ttlSec ?? 600, 1800));
    if (phrase.length < 8) {
      json(res, 400, { ok: false, error: "phrase required (>= 8 chars)" });
      return;
    }
    const key = keyOfBody(body);
    guard.arm(key, phrase, ttlSec);
    log.info({ instance: key, ttlSec }, "claim mode armed"); // 暗号本身不进日志
    json(res, 200, { ok: true, instance: key, expiresAt: Date.now() + ttlSec * 1000 });
  };
};

/** 不回暗号本身: 它是准入凭据, status 不需要它 (corps init 自己手里有)。 */
export const makeClaimStatusHandler = ({ guard }: Pick<Deps, "guard">): Handler => {
  return (req, res) => {
    const q = new URL(req.url ?? "/", "http://x").searchParams;
    const key = keyOfBody({ transport: q.get("transport") ?? "", account: q.get("account") ?? "" });
    json(res, 200, { instance: key, ...guard.status(key), armedInstances: guard.armedKeys() });
  };
};

export const makeClaimResetHandler = ({ guard }: Pick<Deps, "guard">): Handler => {
  return async (req, res) => {
    const body = (await readBody(req).catch(() => ({}))) as Partial<{ transport: string; account: string }>;
    guard.reset(body.transport ? keyOfBody(body) : undefined);
    json(res, 200, { ok: true });
  };
};

/** Send a markdown ack to the user that just completed the claim. */
export const ackClaim = async (
  client: WSClient,
  principal: string,
  log: Logger,
  /** 非企微传输的人话: 回执经它发 (registry.send), 不走企微 client。 */
  via?: (md: string) => Promise<unknown>,
): Promise<void> => {
  try {
    const md =
          "✅ **已设为默认会话**\n\n" +
          "你已被加入本接入层的 `allowFrom`, 这条暗号随即作废。";
    if (via) await via(md);
    else await client.sendMessage(principalChatId(principal), { msgtype: "markdown", markdown: { content: md } });
  } catch (e) {
    log.warn({ err: (e as Error).message }, "claim ack failed");
  }
};

/** Auto-claim: in a fresh install (empty allowFrom) the first DM sender is
 * promoted to super admin without any magic phrase. Group chats are excluded —
 * a randomly-added bot in a group should never auto-promote. */
export const shouldAutoClaim = (cfg: Config, isDm: boolean, account?: string): boolean =>
  isDm
  && (!account || account === DEFAULT_ACCOUNT) // 命名账号的人话永不自动认领: 多 bot 下谁是 owner 要人定 (契约 §3)
  && cfg.wrc.allowFrom.length === 0
  && !anyInstanceAllowFrom(cfg); // 管理员只配了实例名单、全局留空 = 已经有人管, 陌生人的首个私聊不能顶替

/** 任一实例 (transports.feishu|slack 与 accounts.*) 的 allowFrom 非空。 */
const anyInstanceAllowFrom = (cfg: Pick<Config, "transports">): boolean => {
  const t = cfg.transports;
  return [t?.feishu, t?.slack, ...Object.values(t?.accounts ?? {})].some((i) => (i?.allowFrom?.length ?? 0) > 0);
};

export const ackAutoClaim = async (
  client: WSClient,
  principal: string,
  log: Logger,
  /** 非企微传输的人话: 回执经它发 (registry.send), 不走企微 client。 */
  via?: (md: string) => Promise<unknown>,
): Promise<void> => {
  try {
    const md =
          "🛡️ **已自动设为超级管理员**\n\n" +
          `首位单聊用户 \`${principal}\` 被写入 \`defaultChat\` 与 \`wrc.allowFrom\`，` +
          "后续无需再手动授权。如要再添加成员，请编辑 `~/.corps/config.jsonc`。";
    if (via) await via(md);
    else await client.sendMessage(principalChatId(principal), { msgtype: "markdown", markdown: { content: md } });
  } catch (e) {
    log.warn({ err: (e as Error).message }, "auto-claim ack failed");
  }
};
