import assert from "node:assert/strict";
import { resolveSpawnCwd } from "../daemon/spawn-cwd.js";

// 显式 cwd 不变 (空白首尾也按原样去空)。
assert.equal(resolveSpawnCwd({ explicit: "/work/a", inherit: false, callerCwd: "/work/b" }), "/work/a");
assert.equal(resolveSpawnCwd({ explicit: "  /work/a  ", inherit: true, sourceCwd: "/work/b", callerCwd: "/work/c" }), "/work/a");

// 显式空串 / 纯空白 = 没传, 必须回落到 callerCwd / sourceCwd (不能落 daemon 进程 cwd)。
assert.equal(resolveSpawnCwd({ explicit: "", inherit: false, callerCwd: "/work/caller", sourceCwd: "/work/source" }), "/work/caller");
assert.equal(resolveSpawnCwd({ explicit: "   ", inherit: false, callerCwd: "/work/caller" }), "/work/caller");
assert.equal(resolveSpawnCwd({ explicit: "", inherit: true, sourceCwd: "/work/source", callerCwd: "/work/caller" }), "/work/source");
assert.equal(resolveSpawnCwd({ explicit: "", inherit: false }), undefined);

// 白板 spawn 默认跟随调用方 runningCwd, 不落全局默认。
assert.equal(resolveSpawnCwd({ inherit: false, callerCwd: "/work/caller", sourceCwd: "/work/other" }), "/work/caller");
assert.equal(resolveSpawnCwd({ inherit: false, callerCwd: "  " }), undefined);

// clone (inherit) 默认跟来源同 cwd —— from: 另一个 workspace 的 wizard 也要保住继承。
assert.equal(resolveSpawnCwd({ inherit: true, sourceCwd: "/work/source", callerCwd: "/work/caller" }), "/work/source");
assert.equal(resolveSpawnCwd({ inherit: true, sourceCwd: "", callerCwd: "/work/caller" }), "/work/caller");
assert.equal(resolveSpawnCwd({ inherit: true }), undefined);

console.log("Spawn cwd default passed");
