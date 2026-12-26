// 裸消息 (没显式点名) 在已有 host 的群里该投给谁 —— 纯函数, 无 IO。
//
// 背景: stewardRoute 按 config 绑定 / 默认会话算出「接待人」, 但那个接待人可能早已退群 (host 是别的 wizard)。
// 旧行为: dispatch 见 routed 不在 room 里就 join (via mention) 并给它开 duty —— 把已退群的接待人又拉回来。
// 新口径: 人没点名 + room 已有 live host + 接待人不在 room 里 → 投 host, 不拉人; 点名 `.name` 照旧自动入群。
import { roomHost, whoKey, type RoomState, type Who } from "../shared/room.js";

/** room 的 host 是名册上的真 wizard 时给出它 (引导化身不算: 它是引导期的临时接待, 不是群的常驻 host)。 */
export const liveHostOf = (
  s: RoomState | undefined,
  rec: (uid: string) => { target: string; guide: boolean } | undefined,
): { who: Who; target: string } | undefined => {
  const host = s ? roomHost(s) : undefined;
  const r = host?.kind === "wizard" ? rec(host.id) : undefined;
  return host && r && !r.guide ? { who: host, target: r.target } : undefined;
};

/** 裸消息要不要绕开 routed 改投 host: 人没点名 (named === false) · routed 不在 room 里 · room 有 live host。
 *  named 缺省 (undefined) = 老调用方, 一律走旧路径 (自动入群), 不猜。 */
export const bareDefersToHost = (a: {
  named: boolean | undefined;
  state: RoomState | undefined;
  routed: Who;
  hostLive: boolean;
}): boolean =>
  a.named === false && !!a.state && !a.state.members.has(whoKey(a.routed)) && a.hostLive;

/** 这句人话真正会回话的成员的 target: 点名者 (`to[0]`) > room 的 host > fallback (入站路由出的接待人)。
 *  占位卡头 / 冷启动都该落在它身上: 接待人可能已退群 (话题 room 的 sourceRoute 不认, 回落 stewardReception),
 *  真回话的是账本 wake 出来的 host。不看 row.wake —— 没点名的人话 wake 的是 monitor。取不到 target 就逐级回落。 */
export const replierTargetOf = (a: {
  to: Who[] | undefined;
  host: Who | undefined;
  targetOf: (uid: string) => string | undefined;
  fallback: string;
}): string =>
  [a.to?.[0], a.host].flatMap((w) => (w?.kind === "wizard" ? (a.targetOf(w.id) ?? []) : []))[0] ?? a.fallback;
