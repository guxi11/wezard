// 多账号命名空间 (纯函数): 同一平台的多个 bot = 同一传输种类 (kind) 下多个命名账号 (account)。
// 契约见 docs/evolve/multi-account-transport.md §2。唯一读写「feishu@sales:」这种前缀的地方 —— 别处不许再手写
// `/^(feishu|slack):/` 之类的正则, 一律走 parseNs / nsPrefix / NS_RE。
//
//   默认账号 (名字 "default"): 前缀与老版本一字不同 —— `feishu:chat:oc_x` / `feishu:ou_x` (无数据迁移)
//   命名账号 sales          : `feishu@sales:chat:oc_x` / `feishu@sales:ou_x`
export type NsKind = "feishu" | "slack";
export const NS_KINDS: readonly NsKind[] = ["feishu", "slack"];
export const DEFAULT_ACCOUNT = "default";
/** 账号名: 小写字母开头, ≤20 字符, 不含 `:` `/` `#` `@` (它们在 room id / 键里有别的含义); `default` 保留给老形状。 */
export const ACCOUNT_RE = /^[a-z][a-z0-9_-]{0,19}$/;
export const validAccountName = (s: unknown): s is string => typeof s === "string" && ACCOUNT_RE.test(s) && s !== DEFAULT_ACCOUNT;

/** 带命名空间的 id 的前缀: group 1 = kind, group 2 = 账号 (缺 = 默认)。要整串匹配加 `:`。
 *  显式写出的 `@default` (`feishu@default:…`) 不是合法前缀: 默认账号的唯一写法是无 `@` 的老形状, 否则同一个人 / 群会有两种 id。 */
export const NS_RE = /^(feishu|slack)(?:@(?!default:)([a-z][a-z0-9_-]{0,19}))?:/;

export interface Ns { kind: NsKind; account: string; rest: string }

/** `feishu@sales:chat:oc_x` → {feishu, sales, "chat:oc_x"}; `feishu:ou_x` → {feishu, default, "ou_x"}; 不带命名空间 = undefined。 */
export const parseNs = (id: string): Ns | undefined => {
  const m = NS_RE.exec(id ?? "");
  return m ? { kind: m[1] as NsKind, account: m[2] ?? DEFAULT_ACCOUNT, rest: id.slice(m[0].length) } : undefined;
};

/** kind + 账号 → 前缀 (含结尾冒号)。默认账号 / 省略 = 老前缀 `feishu:`。 */
export const nsPrefix = (kind: NsKind, account: string = DEFAULT_ACCOUNT): string =>
  account === DEFAULT_ACCOUNT || !account ? `${kind}:` : `${kind}@${account}:`;

/** 注册键: 默认账号 = 种类本身 (`feishu`), 命名账号 = `feishu#sales`。 */
export const instanceKey = (kind: string, account: string = DEFAULT_ACCOUNT): string =>
  account === DEFAULT_ACCOUNT || !account ? kind : `${kind}#${account}`;
export const parseInstanceKey = (key: string): { kind: string; account: string } => {
  const i = key.indexOf("#");
  return i < 0 ? { kind: key, account: DEFAULT_ACCOUNT } : { kind: key.slice(0, i), account: key.slice(i + 1) };
};

/** 去掉命名空间前缀 (含账号段), 不带命名空间 = 原样: `feishu@sales:chat:oc_x` → `chat:oc_x`。给「前缀可选再接 chat: / user:」这类判断用, 别再手写 `(?:(?:feishu|slack):)?`。 */
export const stripNs = (id: string): string => parseNs(id)?.rest ?? id;
export const isNamespaced = (id: string | undefined): id is string => !!id && NS_RE.test(id);
export const accountOfId = (id: string): string | undefined => parseNs(id)?.account;
/** 同一个 id 换到另一个账号 (不带命名空间 = 原样)。 */
export const withAccount = (id: string, account: string): string => {
  const ns = parseNs(id);
  return ns ? nsPrefix(ns.kind, account) + ns.rest : id;
};
/** 去掉账号段 (比较「是不是同一个原生对象」用): `feishu@sales:chat:oc_x` → `feishu:chat:oc_x`。 */
export const stripAccount = (id: string): string => withAccount(id, DEFAULT_ACCOUNT);
