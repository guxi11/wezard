// respawn 熔断: 同一个 wizard 在滑动窗口内重生次数超限就暂停, 窗口滑出再放行。
//
// 为什么按「次数」而不按「失败」: CLI 起来 (就绪判据过了) 随即崩退的循环里, 每一次 respawn
// 都**成功**返回, 只有次数能看出它在空转 (2026-12 macOS pty 被占满: iTerm 开不了新窗口)。
// 阈值内的正常重生 (被 earlyoom 杀 / 空闲回收后被叫醒) 不受影响。纯判定 `judge` 与带状态的
// 外壳分开, IO / 时钟都在调用方。

export interface BreakerLimits { maxAttempts: number; windowMs: number }

export type Verdict = { allow: true } | { allow: false; retryAt: number; attempts: number };

/** 窗口内已有 maxAttempts 次就拦, 放行时刻 = 最老那次滑出窗口。maxAttempts ≤ 0 = 不设防。 */
export const judge = (attempts: readonly number[], now: number, { maxAttempts, windowMs }: BreakerLimits): Verdict => {
  if (maxAttempts <= 0) return { allow: true };
  const live = attempts.filter((t) => now - t < windowMs);
  return live.length < maxAttempts ? { allow: true } : { allow: false, retryAt: Math.min(...live) + windowMs, attempts: live.length };
};

export interface SpawnBreaker {
  /** 放行则记一次尝试; 拦下则返回 verdict, `first` = 这一轮封堵里的第一次 (调用方据此只提示一次)。 */
  gate(key: string, now?: number): { allow: true } | { allow: false; retryAt: number; attempts: number; first: boolean };
  /** 人主动 /new 等: 清掉这个 key 的历史。 */
  reset(key: string): void;
}

export const createSpawnBreaker = (limits: () => BreakerLimits): SpawnBreaker => {
  const history = new Map<string, number[]>();
  const announced = new Set<string>();
  return {
    gate: (key, now = Date.now()) => {
      const l = limits();
      const live = (history.get(key) ?? []).filter((t) => now - t < l.windowMs);
      const v = judge(live, now, l);
      if (v.allow) {
        history.set(key, [...live, now]);
        announced.delete(key);
        return v;
      }
      const first = !announced.has(key);
      announced.add(key);
      return { ...v, first };
    },
    reset: (key) => { history.delete(key); announced.delete(key); },
  };
};
