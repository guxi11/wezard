// MCP 工具延迟的小窗口统计 (趋势行用): 退化 (例如 chat_reply p50 从 44 涨到 99ms) 要在一周内被看见,
// 而不是靠人追问。每个工具只留最近 N 个样本, 内存 O(工具数 × N), 读时才排序。
export interface ToolLatency {
  record: (tool: string, ms: number, at?: number) => void;
  /** 最近 windowMs 内某工具的 p50 (ms); 没有样本 = undefined。 */
  p50: (tool: string, windowMs: number, now?: number) => number | undefined;
  /** 最近 windowMs 内某工具的样本数。 */
  count: (tool: string, windowMs: number, now?: number) => number;
}

export const percentile = (xs: readonly number[], p: number): number | undefined => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
};

export const createToolLatency = (perTool = 200): ToolLatency => {
  const samples = new Map<string, Array<{ at: number; ms: number }>>();
  const within = (tool: string, windowMs: number, now: number): number[] =>
    (samples.get(tool) ?? []).filter((s) => s.at >= now - windowMs).map((s) => s.ms);
  return {
    record: (tool, ms, at = Date.now()) => {
      const xs = samples.get(tool) ?? [];
      xs.push({ at, ms });
      if (xs.length > perTool) xs.splice(0, xs.length - perTool);
      samples.set(tool, xs);
    },
    p50: (tool, windowMs, now = Date.now()) => percentile(within(tool, windowMs, now), 50),
    count: (tool, windowMs, now = Date.now()) => within(tool, windowMs, now).length,
  };
};

/** 进程级默认实例: mcp-http 记, 趋势行读。 */
export const toolLatency: ToolLatency = createToolLatency();
