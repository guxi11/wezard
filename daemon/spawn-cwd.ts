import { expandHome } from "../shared/paths.js";

/** spawn / clone 的默认工作区。
 *  显式 cwd 原样优先; 省略时:
 *  - clone (inherit) 跟来源会话同目录 —— fork 必须同 cwd, 否则 --resume 找不到会话退化成空白;
 *  - 白板 spawn 继承调用方此刻的工作区, 而不是全局默认 cfg.wrc.cwd。
 *  `explicit` 收原始输入, 仅在非空时才 expandHome —— expandHome("") 会 resolve("") 成
 *  daemon 进程 cwd, 把「没传 cwd」伪装成一个显式目录, 短路掉下面全部回落。 */
export const resolveSpawnCwd = (args: {
  explicit?: string;
  inherit: boolean;
  sourceCwd?: string;
  callerCwd?: string;
}): string | undefined => {
  const raw = (args.explicit ?? "").trim();
  const explicit = raw ? expandHome(raw) : "";
  if (explicit) return explicit;
  const caller = (args.callerCwd ?? "").trim();
  const picked = args.inherit ? (args.sourceCwd ?? "").trim() || caller : caller;
  return picked || undefined;
};
