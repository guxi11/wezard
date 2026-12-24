// 依赖真 Codex CLI 的测试: 本机没装 (spawn ENOENT) 就跳过而不是红 —— 缺二进制不是代码回归。
// 用 WEZARD_TEST_CODEX_BIN 指向别处的 codex 即可恢复运行。
import { spawnSync } from "node:child_process";

export const codexAvailable = (bin: string): boolean => !spawnSync(bin, ["--version"], { stdio: "ignore" }).error;

/** 缺二进制: 打印原因并以 0 退出 (cleanup 先清掉测试已建的临时目录)。 */
export const skipWithoutCodex = (name: string, bin: string, cleanup: () => void = () => undefined): void => {
  if (codexAvailable(bin)) return;
  cleanup();
  console.log(`${name}: SKIP — 找不到 codex 二进制 (${bin}); 装上或设 WEZARD_TEST_CODEX_BIN 后再跑`);
  process.exit(0);
};
