// tmux 主 session 名: 缺省连旧代名一起认 (升级用户的老 pane), 显式写了精确匹配; 写永远用现行值。
import assert from "node:assert/strict";
import { BRAND, BRANDS } from "../shared/brand-ids.js";
import { ConfigSchema } from "../shared/config.js";
import { isOurTmuxSession, tmuxSessionOf, tmuxSessionsOurs } from "../shared/tmux-session.js";
import { skipReason, type ZPane } from "../daemon/zombie-panes.js";

const ok = (what: string): void => console.log(`  ✓ ${what}`);
const unset = { wrc: {} };
const explicit = (p: string) => ({ wrc: { tmuxPrefix: p } });
const [cur, ...legacy] = BRANDS;

// 缺省: 写现行名, 认现行 + 两代旧名
assert.equal(tmuxSessionOf(unset), BRAND);
assert.deepEqual(tmuxSessionsOurs(unset), BRANDS);
assert.ok(legacy.length >= 2);
for (const s of [cur!, ...legacy]) assert.equal(isOurTmuxSession(unset, s), true, `缺省时 ${s} 算我们的`);
assert.equal(isOurTmuxSession(unset, "work"), false, "用户自己的 session 不算");
assert.equal(isOurTmuxSession(unset, `${cur}-warm`), false, "暖 / usage session 不是主 session");
assert.equal(isOurTmuxSession(explicit("  "), legacy[0]!), true, "空白串等于没写");
ok("缺省: 写现行名, 认现行 + 旧代名, 不认别人的 / -warm");

// 显式: 精确匹配, 写与认同一个值
assert.equal(tmuxSessionOf(explicit("mine")), "mine");
assert.deepEqual(tmuxSessionsOurs(explicit("mine")), ["mine"]);
assert.equal(isOurTmuxSession(explicit("mine"), "mine"), true);
for (const s of [cur!, ...legacy, "mine-warm", "min"]) assert.equal(isOurTmuxSession(explicit("mine"), s), false, `显式 mine 时 ${s} 不算`);
assert.equal(isOurTmuxSession(explicit(legacy[0]!), cur!), false, "显式钉旧名 (本机 cutover 的做法) = 只认旧名, 不顺带认现行名");
assert.equal(isOurTmuxSession(explicit(legacy[0]!), legacy[0]!), true);
ok("显式: 精确匹配 (含显式钉旧名)");

// schema: 没写 = undefined (能区分), 写了原样带出
const base = { bot: { botId: "b", secret: "s" }, allowFrom: ["u"] } as Record<string, unknown>;
const parsed = (wrc: Record<string, unknown>) => ConfigSchema.parse({ ...base, wrc });
assert.equal(parsed({}).wrc.tmuxPrefix, undefined, "不写 → undefined (不再被 default 抹平)");
assert.equal(parsed({ tmuxPrefix: "mine" }).wrc.tmuxPrefix, "mine");
assert.equal(ConfigSchema.parse(base).wrc.tmuxPrefix, undefined, "整个 wrc 缺省也是 undefined");
ok("schema 区分「没写」与「显式写」");

// 僵尸 pane 回收的主 session 判据: 缺省配置下旧名 session 里的壳不再被当 other-session
const pane = (session: string): ZPane => ({ id: "%1", pid: 1, command: "bash", managed: true, dead: false, session, activity: 0 } as unknown as ZPane);
const c = (cfg: { wrc: { tmuxPrefix?: string } }) => ({ mainSessions: tmuxSessionsOurs(cfg), now: 10_000_000, idleMs: 1000, childCount: 0, owners: 0 });
assert.notEqual(skipReason(pane(legacy[0]!), c(unset)), "other-session", "缺省: 旧名 session 里的 pane 进入后续判据");
assert.equal(skipReason(pane(legacy[0]!), c(explicit("mine"))), "other-session", "显式: 旧名 session 不碰");
assert.equal(skipReason(pane("work"), c(unset)), "other-session", "用户自己的 session 照旧不碰");
ok("zombie-panes.skipReason 按 mainSessions 判");
console.log("tmux-session: ok");
