// v3 §3 领主指定: 聊天的领主从「默认会话 (untagged)」升为「可绑定的身份」。
//
// 这里只放判定与解析的纯函数, 不写盘、不 spawn:
//   stewardIdentityOf  这个聊天此刻的领主身份 (config 绑定 > 现存默认会话)
//   stewardRoute       裸消息该投给谁 (接待解析; 需要新开化身时给出描述子, 由调用方落盘/起 pane)
//   isStewardTarget    一个 target 是否该聊天的领主化身 —— 手闸 (approval) 与宪章 steward 章的判定面
//   markGlobalSteward  boot 落位: home (defaultChat) 的默认会话标记为全局领主身份的锚点
//   stewardsAt         某个目录上已有的领主身份 (<role, workspace> 唯一确定身份): 引导 / set_workspace 查重
//
// 「boot 时把存量聊天的 untagged wizard 写进运行时绑定」不另做快照: untagged 记录本身就是
// 事实之源, 每次现读 (stewardIdentityOf 的回落分支) —— 快照反而会在 respawn / forget 之后漂移。
import type { Config } from "../shared/config.js";
import { baseOfKey, keyOf, tagOfKey, uniqueTag } from "../shared/session-label.js";
import { instanceName, normPath } from "./classes.js";
import { anchorOf, identityFieldsOf, identityOf, openInstance, type WizardKind, type WizardRecord, type WizardStore } from "./wizard.js";
import { channelOf } from "./channel-posts.js";

/** config 里显式绑定的领主身份名 (chatPolicy.<base>.steward); "" = 没绑。 */
export const appointedSteward = (cfg: Config, base: string): string =>
  ((cfg.chatPolicy?.[base] as { steward?: string } | undefined)?.steward ?? "").trim();

/** 频道领主表 (wrc.channel.steward, 键 = 裸 topic_id; §6): 与 chatPolicy 是两张互不覆盖的表,
 *  频道先查自己的 —— 频道绑定不落 chatPolicy, 群聊绑定也不落频道表。人 2026-11-17 拍板: 领主的
 *  绑定粒度是**频道**, 频道里每个帖子 (原生帧的 chat:opk… base) 经 channel-posts 映射到频道键,
 *  复用同一个绑定; 桥接帧的 base chat:<topic_id> 直接就是频道键。认不出频道时恒空。 */
export const appointedChannelSteward = (cfg: Config, base: string): string => {
  const topicId = channelOf(cfg, base);
  if (!topicId) return "";
  return ((cfg.wrc.channel.steward ?? {})[topicId] ?? "").trim();
};

/** 该聊天此刻的领主身份 id: config 显式绑定 > 该聊天现存的默认会话 (untagged 记录, 旧行为)。
 *  绑定了但名字解析不到 / 属于别的机器人 → 当作没绑 (回落默认会话): 绑定错由 config 校验报,
 *  接待与手闸不该跟着一个悬空名字一起失效。没有领主 → undefined。 */
export const stewardIdentityOf = (cfg: Config, store: WizardStore | undefined, base: string): string | undefined => {
  const name = appointedChannelSteward(cfg, base) || appointedSteward(cfg, base);
  if (name) {
    // 绑定存的是**领主名** (人 2026-11-23) —— 领主名不在 wizard 名册里 (名册里是 <领主名>-<序号> 的分身),
    // 先问领主表, 再回落到普通身份名。
    const cls = store?.classes?.byName(name);
    if (cls) return cls.id;
    const rec = store?.byName(name);
    if (rec) return identityOf(rec);
  }
  const own = store?.get(base);
  return own ? identityOf(own) : undefined;
};

/** 领主的种类: 只有它们算「这个目录的领主」(<role, workspace> 的唯一性只管这两种角色)。 */
export const STEWARD_KINDS: readonly WizardKind[] = ["global-steward", "steward"];

/** 某个目录上已有的领主身份 (每身份一条锚点记录, 按 target 字典序稳定)。
 *  判据分两层: 显式 (锚点的 workspace 就是这个目录) 优先, 其次是「没写 workspace 的锚点,
 *  它活会话的 cwd 就是这个目录」(cwdOf 返回 "" 视为不知道, 不匹配); 推断层里全局领主优先 ——
 *  兜底目录上堆着很多存量群的默认会话, 新群给这个目录指的是全局领主。取第一个非空的层。 */
export const stewardsAt = (
  store: WizardStore | undefined,
  base: string,
  workspace: string,
  cwdOf: (target: string) => string = () => "",
): WizardRecord[] => {
  if (!store) return [];
  const want = normPath(workspace);
  // 领主世界先问领主表: <role, workspace> 唯一的那条领主记录就是判据 (人 2026-11-18)。
  // 命中就回它的锚点分身 —— 调用方要的是「这个目录上的领主是谁」。
  const cls = want ? store.classes?.byKey("steward", want) : undefined;
  const listed = cls ? anchorOf(store, cls.id) : undefined;
  if (listed) return [listed];
  const anchors = [...new Set(store.all().map((w) => identityOf(w)))]
    .map((id) => anchorOf(store, id))
    .filter((a): a is WizardRecord => !!a && !!a.name && !!a.kind && STEWARD_KINDS.includes(a.kind))
    .sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
  const explicit = anchors.filter((a) => normPath(a.workspace ?? "") === want);
  const inferred = anchors.filter((a) => !(a.workspace ?? "").trim() && !!normPath(cwdOf(a.target)) && normPath(cwdOf(a.target)) === want);
  return [explicit, inferred.filter((a) => a.kind === "global-steward"), inferred].find((t) => t.length) ?? [];
};

/** 该身份在一个聊天里的化身记录: untagged 优先 (绑定恰好指向旧默认会话的身份时仍是它),
 *  其余按出生先后 —— 结果与记录顺序无关, 恒定可复现。 */
const manifestationIn = (store: WizardStore, identity: string, base: string) =>
  store.all()
    .filter((w) => identityOf(w) === identity && baseOfKey(w.target) === base)
    .slice()
    .sort((a, b) => Number(!!tagOfKey(a.target)) - Number(!!tagOfKey(b.target)) || a.bornAt - b.bornAt || (a.target < b.target ? -1 : 1))[0];

/** 本 room 里某个领主身份 (领主 id 或普通身份 id) 的化身 target —— 没有就开一个; 名册缺席 = ""。
 *  人 2026-11-23: **绑定只绑身份 (领主名), 化身按 room 解析** —— 绝不把别的 room 的 target 当本
 *  room 的领主 (那会把别人家的分身拉进来当 host)。领主是领序号的新分身 (openInstance: 本 room
 *  已有就复用它, 没有才 allocOrdinal); 非领主身份是本 room 的又一条同身份记录 (名字取身份名 +
 *  uniqueTag 防撞, 身份级字段从锚点继承), 与 stewardRoute.open 同一形态。 */
export const localManifestation = (
  store: WizardStore | undefined,
  base: string,
  identity: string,
  kind?: WizardKind,
): string => {
  if (!store || !identity) return "";
  const hit = manifestationIn(store, identity, base);
  if (hit) return hit.target;
  const anchor = anchorOf(store, identity);
  const opened = openInstance(store, base, identity, kind ?? anchor?.kind ?? "steward");
  if (opened) return opened;
  if (!anchor?.name) return "";
  const taken = new Set(store.all().filter((w) => baseOfKey(w.target) === base).map((w) => tagOfKey(w.target)).filter(Boolean));
  const target = keyOf(base, uniqueTag(anchor.name, taken));
  const k = kind ?? anchor.kind;
  store.upsert(target, { ...identityFieldsOf(anchor), identity, name: anchor.name, ...(k ? { kind: k } : {}) });
  return target;
};

/** 全局领主的身份 id (锚点优先, 再按出生先后); 没有 = undefined。stewardRoute ③ 与「解绑回落」共用同一把尺子。 */
export const globalStewardIdentity = (store: WizardStore | undefined): string | undefined => {
  const g = store?.all()
    .filter((w) => w.kind === "global-steward" && w.name)
    .slice()
    .sort((a, b) => Number(a.target !== identityOf(a)) - Number(b.target !== identityOf(b)) || a.bornAt - b.bornAt)[0];
  return g ? identityOf(g) : undefined;
};

/** 单聊此刻的接待身份 = stewardRoute 的 ①②③ 折成身份: config 绑定 > 默认会话 > 全局领主。
 *  单聊不走引导, 没绑就是全局领主接待; 本函数是「绑 / 解绑之后 host 该是谁」的唯一答案。 */
export const dmReceptionIdentity = (cfg: Config, store: WizardStore | undefined, base: string): string | undefined =>
  stewardIdentityOf(cfg, store, base) ?? globalStewardIdentity(store);

/** 绑定的目标 (`chatPolicy.<聊天>.steward` / `wrc.channel.steward.<topic>`) 写的是不是一个认得的领主: 领主名 (首选) 或身份 / 分身名。
 *  写错一个字符的绑定读侧会静默当没绑 (stewardIdentityOf 悬空回落), 人看到的是「绑了但没生效」—— 写入时拒掉并给候选。
 *  不是这两条路径 / 值为空 (解绑) / 没有名册 = 放行 (undefined)。 */
export const stewardBindingError = (
  store: WizardStore | undefined,
  path: readonly string[],
  op: string | undefined,
  value: unknown,
): string | undefined => {
  const isBinding = (path[0] === "chatPolicy" && path.length === 3 && path[2] === "steward")
    || (path[0] === "wrc" && path[1] === "channel" && path[2] === "steward" && path.length >= 4);
  if (!isBinding || !store?.classes || (op ?? "set") !== "set" || typeof value !== "string") return undefined;
  const name = value.trim().replace(/^\./, "");
  if (!name || store.classes.byName(name) || store.byName(name)) return undefined;
  const classes = store.classes.all().filter((c) => c.role === "steward" && c.name).map((c) => c.name);
  return `不认识领主「${value}」: 绑定要写已有的领主名` + (classes.length ? ` (现有: ${classes.join(" / ")}; 也可 wizard_roster({classes:true}) 查)` : " (本机还没有领主)");
};

export interface StewardRoute {
  /** 裸消息的投递目标。 */
  target: string;
  /** 解析认定要在 base 新开一个领主化身 (记录还没落): 调用方须 upsert 记录并起 pane,
   *  目录用 workspace (身份锚点的工作区)。undefined = 无需新开。
   *  `classId` 非空 = 这个身份是一个领主: 调用方要先 `allocOrdinal` 领序号, 名字取
   *  `<领主名>-<序号>` 并按它落 target —— 本函数是纯的, 不分配序号 (target 只是按下一个
   *  序号猜的那个, 调用方必须用自己算出的 final target)。 */
  fresh?: { identity: string; name: string; kind?: WizardKind; workspace?: string; classId?: string };
}

/** 裸消息 (无点名、无引用) 的接待解析 (§3):
 *  ① config 绑定的领主身份 → 其在本群的化身; 没有化身 → 新开 (名字/种类/工作区取身份锚点)。
 *  ② 该聊天已有默认会话 (untagged 记录) → 它 —— 与旧行为一比一 (bare → base)。
 *  ③ 全新聊天 (连 untagged 记录都没有) → 全局领主 (kind:global-steward, 同 bot) 在本群的化身;
 *     没有化身 → 新开。新群从此不再 auto-spawn 兜底目录的默认会话。
 *  ④ 连全局领主都没有 (home 还没被认领) → base 本身, 与旧「裸消息落本聊天」等形
 *     (dispatch 会回「还没有会话 — 发 /new」)。
 *  纯函数: 不写盘; fresh 只描述要开什么。 */
export const stewardRoute = (
  cfg: Config,
  store: WizardStore | undefined,
  base: string,
  cwdOf?: (target: string) => string,
  /** 多源绑定 (§4.1): 源已绑进 room R 时, 接待对象 = R 的 host —— 不是该源自己的领主绑定化身。
   *  由调用方注入 (本模块不持有 room 账本); 返回 undefined = 恒等路径 (走下面的原逻辑)。 */
  boundRoute?: (base: string) => { target: string } | undefined,
): StewardRoute => {
  const boundHit = boundRoute?.(base);
  if (boundHit) return { target: boundHit.target };
  if (!store) return { target: base };
  const open = (identity: string): StewardRoute => {
    const hit = manifestationIn(store, identity, base);
    if (hit) return { target: hit.target };
    const anchor = anchorOf(store, identity);
    if (!anchor?.name) return { target: base };
    const taken = new Set(store.all().filter((w) => baseOfKey(w.target) === base).map((w) => tagOfKey(w.target)).filter(Boolean));
    const cls = store.classes?.get(identity);
    // 身份级 workspace (新群引导落的 / 领主行) 优先; 没写才从锚点会话的 live cwd 推。
    const workspace = (cls ? cls.workspace : anchor.workspace) || cwdOf?.(anchor.target) || undefined;
    // 分身的名字是 <领主名>-<下一个序号>; 序号由调用方领 (纯函数不分配)。
    const name = cls ? cls.name : anchor.name;
    const tag = cls ? instanceName(cls.name, cls.nextOrdinal) : anchor.name;
    return {
      target: keyOf(base, uniqueTag(tag, taken)),
      fresh: {
        identity, name,
        ...(anchor.kind ? { kind: anchor.kind } : {}),
        ...(workspace ? { workspace } : {}),
        ...(cls ? { classId: cls.id } : {}),
      },
    };
  };
  const bound = appointedChannelSteward(cfg, base) || appointedSteward(cfg, base);
  if (bound) {
    // 绑的是领主名 (人 2026-11-23): 领主名不在 wizard 名册里, 先问领主表 —— 本 room 没有化身时
    // open() 给的是 fresh 描述子 (classId), 调用方领号新开, 不会拉别的 room 的分身。
    const cls = store.classes?.byName(bound);
    if (cls) return open(cls.id);
    const rec = store.byName(bound);
    if (rec) return open(identityOf(rec));
  }
  if (store.get(base)) return { target: base };
  const globalId = globalStewardIdentity(store);
  if (globalId) return open(globalId);
  return { target: base };
};

/** target 是否「它所在聊天的领主化身」—— 旧判定是 !tagOfKey(target) (默认会话即领主);
 *  新判定 = 它属于该聊天此刻的领主身份 (config 绑定优先)。绑定换人后, 旧默认会话不再是
 *  领主 (手闸不 arm、宪章不再带领主章); 被指定的化身即使是 tagged 也算。没有记录的
 *  target 永远不算 (手闸只管名册里的人)。 */
export const isStewardTarget = (cfg: Config, store: WizardStore | undefined, target: string): boolean => {
  const rec = store?.get(target);
  if (!rec) return false;
  const id = stewardIdentityOf(cfg, store, baseOfKey(target));
  return !!id && identityOf(rec) === id;
};

/** boot 落位 (§3): home (defaultChat) 现存的默认会话标记为全局领主身份的锚点化身
 *  (kind: global-steward)。幂等; home 还没有记录 (未被认领的新装机) 不造幽灵记录 ——
 *  认领 (claim) 落了 defaultChat 之后下一次 boot 自然接上。 */
export const markGlobalSteward = (store: WizardStore, home: string): { marked: boolean; target: string } => {
  const h = home.trim();
  if (!h || !store.get(h) || store.get(h)?.kind === "global-steward") return { marked: false, target: h };
  store.upsert(h, { kind: "global-steward" });
  return { marked: true, target: h };
};

/** 泵投递拿到 gone 后能不能替这条记录冷启动。记录形态一律: 帖 room 的分身记录与起过会话的分身
 *  记录长得一样 (openInstance 只继承身份级字段), 所以只看「有没有过会话的证据」:
 *   - endedAt 在 → stop_wizard 显式结束过 (人的动作), 不替它重生;
 *   - parent / clonedFrom / forkOf / tier 在 → 当年是 spawn / clone 出来的, 有过会话;
 *   - 它在本机任何 room 里发过言 → 有过会话;
 *   - 现在已有绑定 → 不是 gone。
 *  判据不齐时宁可不重生 (误重生 = 白花一次 spawn 并复活一个被人收掉的会话; 漏判只是这一条晚点到)。 */
export const coldStartVerdict = (a: {
  rec: WizardRecord | undefined;
  spoke: boolean;
  hasBinding: boolean;
  spawning: boolean;
}): "yes" | "declined" | "birthing" =>
  a.rec && a.rec.endedAt === undefined
    && !a.rec.parent && !a.rec.clonedFrom && !a.rec.forkOf && !a.rec.tier
    && !a.spoke && !a.hasBinding
    ? (a.spawning ? "birthing" : "yes")
    : "declined";
