// 企微的 room id ↔ 原生地址 (纯函数)。企微旧 id 一个不改 (docs/evolve/agentteam-transport.md §2):
//   chat:<chatid>        群 (含 `~bot` 后缀、频道帖子的 opk… 群、存档频道 chat:<topic_id>: 同形, 只能当群)
//   user:<userid>        单聊
//   topic:<T>/<P>        频道帖子 (一帖一 room); topic_id 含 `/` 时按已知频道表取最长匹配 (parseTopicRoomIdWith)
//   me:<…>               `.me` 路由: 归企微但不是可发的地址 (addrOf = undefined, 出站在原发生地由占位气泡处理)
// 不归企微: `chat:wx_…` (微信), `feishu:` / `slack:` (新传输), `dm:` / `adhoc:` (不绑传输)。
// `#slot` 是 target key 的槽位后缀, 不是 room id 的一部分: 解析时剥掉 (所以 roomOf(addrOf(r)) === r 只对不带槽位的 r 成立)。
import { nsPrefix, parseNs } from "../../../shared/account-ns.js";
import { parseTopicRoomIdWith, topicRoomId } from "../../../shared/topic-room.js";
import { transportOfRoomId } from "../../../shared/room-kind.js";
import type { Addr } from "../../../shared/transport.js";

const baseOf = (room: string): string => room.split("#")[0] ?? "";

/** 这个 room id 归企微吗 (形状层面; `me:` 也归它)。 */
export const wecomOwns = (room: string): boolean => {
  const r = baseOf(room);
  return transportOfRoomId(r) === "wecom" && /^(chat|user|topic|me):./u.test(r);
};

/** room id → 企微原生地址; 不归企微 / 不是可发的 room (me: / 残缺的 topic:) = undefined。 */
export const wecomAddrOf = (room: string, channels: readonly string[] = []): Addr | undefined => {
  const r = baseOf(room);
  if (!wecomOwns(r)) return undefined;
  if (r.startsWith("topic:")) {
    const t = parseTopicRoomIdWith(r, channels);
    return t ? { kind: "thread", container: t.channel, root: t.post } : undefined;
  }
  if (r.startsWith("user:")) return { kind: "direct", chat: r.slice("user:".length) };
  if (r.startsWith("chat:")) return { kind: "group", chat: r.slice("chat:".length) };
  return undefined;
};

/** 与 wecomAddrOf 互逆。 */
export const wecomRoomOf = (a: Addr): string =>
  a.kind === "thread" ? topicRoomId(a.container, a.root) : a.kind === "direct" ? `user:${a.chat}` : `chat:${a.chat}`;

// ── 命名企微账号 (多 bot) ────────────────────────────────────────────────────────
//   wecom@b2:chat:<chatid>   群      wecom@b2:user:<userid>   单聊      wecom@b2:<userid>   人 (审批卡去处 / allowFrom 里的写法)
// 命名账号只有群 / 单聊 (没有频道 / topic / me:): 前缀只经 shared/account-ns.ts 读写。默认账号的函数就是上面那几个, 一字不变。
export interface NamedWecomAddr {
  account: string;
  prefix: string;
  owns: (room: string) => boolean;
  addrOf: (room: string) => Addr | undefined;
  roomOf: (a: Addr) => string;
  /** 企微 userid → 带命名空间的人 id。 */
  humanId: (userid: string) => string;
}

export const makeNamedWecomAddr = (account: string): NamedWecomAddr => {
  const prefix = nsPrefix("wecom", account);
  const restOf = (id: string): string | undefined => {
    const ns = parseNs(baseOf(id));
    return ns && ns.kind === "wecom" && ns.account === account ? ns.rest : undefined;
  };
  const addrOf = (room: string): Addr | undefined => {
    const rest = restOf(room);
    if (!rest) return undefined;
    const m = /^(chat|user):(.+)$/.exec(rest);
    // 不带 chat: / user: 的是人的 id (审批卡去处): 发单聊; 带别的段 (`topic:` / `me:` / `thread:` …) 的不是命名企微认得的东西
    return m ? { kind: m[1] === "chat" ? "group" : "direct", chat: m[2]! } : /[:/]/.test(rest) ? undefined : { kind: "direct", chat: rest };
  };
  return {
    account,
    prefix,
    owns: (room) => restOf(room) !== undefined,
    addrOf,
    roomOf: (a) => `${prefix}${a.kind === "direct" ? "user" : "chat"}:${a.kind === "thread" ? a.container : a.chat}`,
    humanId: (userid) => `${prefix}${userid}`,
  };
};

/** 默认账号的同形接口 (适配器里统一调用): 就是上面的老函数。 */
export const defaultWecomAddr = (channels: () => readonly string[]): Pick<NamedWecomAddr, "owns" | "addrOf" | "roomOf"> & { humanId: (u: string) => string } => ({
  owns: wecomOwns,
  addrOf: (room) => wecomAddrOf(room, channels()),
  roomOf: wecomRoomOf,
  humanId: (u) => u,
});
