// 飞书的 room id ↔ 原生地址 (纯函数)。id 形状与 shared/room-kind.ts 的推断一致:
//   feishu:chat:<chat_id>               群          → { kind: "group", chat }
//   feishu:user:<open_id>               单聊        → { kind: "direct", chat: <open_id> }  (发单聊直接按 open_id 投, 不需要 p2p 的 chat_id)
//   feishu:thread:<chat_id>/<root_msg>  话题 / 线程  → { kind: "thread", container: chat_id, root: 根消息 id }
// 人的 id 一律 `feishu:<open_id>`。
// 多账号 (docs/evolve/multi-account-transport.md): 命名账号把前缀换成 `feishu@<account>:` (其余形状不变), 前缀只经
// shared/account-ns.ts 读写。makeAddr(account) 产出该账号的一组函数; 文件末尾的具名导出 = 默认账号, 与老版本一字不变。
import { DEFAULT_ACCOUNT, nsPrefix, parseNs } from "../../../shared/account-ns.js";
import type { Addr } from "../../../shared/transport.js";

export const makeAddr = (account: string = DEFAULT_ACCOUNT) => {
  const acct = account || DEFAULT_ACCOUNT;
  const prefix = nsPrefix("feishu", acct);
  /** 去掉本账号前缀; 不是本账号的 id = undefined (默认账号只认无 `@` 的前缀, 绝不认 `feishu@x:`)。 */
  const restOf = (id: string): string | undefined => {
    const ns = parseNs(id);
    return ns && ns.kind === "feishu" && ns.account === acct ? ns.rest : undefined;
  };

  const owns = (room: string): boolean => restOf(room) !== undefined;

  const roomOf = (a: Addr): string =>
    a.kind === "thread" ? `${prefix}thread:${a.container}/${a.root}` : `${prefix}${a.kind === "direct" ? "user" : "chat"}:${a.chat}`;

  const addrOf = (room: string): Addr | undefined => {
    const m = /^(chat|user|thread):(.+)$/.exec(restOf(room) ?? "");
    if (!m) return undefined;
    if (m[1] !== "thread") return { kind: m[1] === "user" ? "direct" : "group", chat: m[2]! };
    const i = m[2]!.indexOf("/");
    const [container, root] = i < 0 ? ["", ""] : [m[2]!.slice(0, i), m[2]!.slice(i + 1)];
    return container && root ? { kind: "thread", container, root } : undefined;
  };

  /** 飞书 open_id → 带命名空间的人 id。 */
  const humanId = (openId: string): string => `${prefix}${openId}`;
  /** 反向: `feishu:ou_x` / `ou_x` → `ou_x` (只剥本账号前缀)。 */
  const openIdOf = (id: string): string => restOf(id) ?? id;
  /** 容器 / 话题引用 (`feishu:chat:<C>` / `<C>/<R>` …) 去掉本账号前缀与 chat|thread 段, 剩 `<C>` 或 `<C>/<R>`。 */
  const bareOf = (ref: string): string => (restOf(ref) ?? ref).replace(/^(?:chat|thread):/, "");

  return { account: acct, prefix, owns, roomOf, addrOf, humanId, openIdOf, bareOf };
};
export type FeishuAddr = ReturnType<typeof makeAddr>;

/** 默认账号 (老前缀 `feishu:`)。 */
const DEFAULT_ADDR = makeAddr();
export const ROOM_PREFIX = DEFAULT_ADDR.prefix;
export const { roomOf, addrOf, owns, humanId, openIdOf } = DEFAULT_ADDR;
