// 入站落 room 的唯一解析 (agentteam 阶段 2 · P2-cut-room): 一条 HumanLine 该落哪个 room。
// 设计 docs/evolve/agentteam-transport.md §3: bind > 已有 thread room > 适配器遗留钩子 (企微 `opk` 帖子配对) > 新 id。
//   ① bind: 这个入口源 (群 / 帖子群) 已被 room_bind 绑进某个 room → 落那个 room (host / 人专属的显式决定, 压过一切推断);
//   ② 其余交给 registry.roomOfLine: 适配器的遗留钩子 (企微: opk 原生帧配上对 → topicRoomOf 在「新口径 topic:<T>/<P> / 已存在的旧
//      chat:<opk> 帖子 room」之间选, 判据靠注入的 topicFacts) > roomOf(addr) = 传输原生地址编码回 room id (群 `chat:<id>` / 单聊 `user:<id>`)。
// 「已有 thread room」那一环住在适配器的 topicRoomOf 里 (它读账本事实 roomExists / roomKind, 适配器自己不持有账本 → daemon 注入)。
// 纯函数 (账本 / registry 都经 deps 注入), 无 IO。
import type { HumanLine } from "../shared/transport.js";

export interface InboundRoomDeps {
  /** 入口源 (传输原生地址对应的 room id, 如 `chat:wrG` / `chat:opkX`) 已绑进哪个 room; 没绑 = undefined。 */
  roomOfSource: (source: string) => string | undefined;
  /** registry.roomOfLine: 适配器遗留钩子 > roomOf(addr); 传输没注册 = undefined。 */
  roomOfLine: (l: HumanLine) => string | undefined;
  /** 这条人话的入口源 room id = 该传输 roomOf(addr) (不含遗留钩子); 传输没注册 = undefined。 */
  sourceOf: (l: HumanLine) => string | undefined;
}

/** 这条人话落哪个 room。传输没注册 (理论上不会: 行是它自己产的) = undefined, 调用方退回旧路径。 */
export const resolveInboundRoom = (l: HumanLine, d: InboundRoomDeps): string | undefined => {
  const source = d.sourceOf(l);
  if (!source) return undefined;
  return d.roomOfSource(source) ?? d.roomOfLine(l) ?? source;
};
