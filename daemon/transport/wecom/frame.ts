// 企微帧的最小形状与两个纯小工具 (JSON 克隆 / 秒毫秒归一)。适配器内部共用。
export interface Frame { cmd?: string; headers?: { req_id?: string; [k: string]: unknown }; body?: unknown }

/** 句柄里的帧要能 JSON 往返落盘 (bubble-frames.json 那份): 克隆时 undefined 字段自然落掉。 */
export const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** 企微 create_time 有秒也有毫秒两种口径 (< 1e12 视为秒)。 */
export const msOf = (t: number): number => (t < 1e12 ? t * 1000 : t);
