/** spawn / clone 的默认工作区。
 *  显式 cwd 原样优先; 省略时:
 *  - clone (inherit) 跟来源会话同目录 —— fork 必须同 cwd, 否则 --resume 找不到会话退化成空白;
 *  - 白板 spawn 继承调用方此刻的工作区, 而不是全局默认 cfg.wrc.cwd。 */
export const resolveSpawnCwd = (args: {
  explicit?: string;
  inherit: boolean;
  sourceCwd?: string;
  callerCwd?: string;
}): string | undefined => {
  const explicit = (args.explicit ?? "").trim();
  if (explicit) return explicit;
  const caller = (args.callerCwd ?? "").trim();
  const picked = args.inherit ? (args.sourceCwd ?? "").trim() || caller : caller;
  return picked || undefined;
};
