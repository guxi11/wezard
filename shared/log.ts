// Logger: pino → 文件 (daemon 自己开, 不是 service manager 重定向), 带按大小轮转。
import { existsSync, mkdirSync, createWriteStream, openSync, renameSync, statSync, unlinkSync, type WriteStream } from "node:fs";
import { dirname } from "node:path";
import pino, { type Logger, type LoggerOptions } from "pino";
import { expandHome } from "./paths.js";

const ensureDir = (filePath: string): void => {
  const d = dirname(filePath);
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
};

export interface RotateOpts {
  /** 超过这么多字节就轮转; 0 = 不轮转。 */
  maxBytes: number;
  /** 留几份旧的 (`<file>.1` 最新 … `<file>.<keep>` 最老); 0 = 轮转时直接丢掉旧内容。 */
  keep: number;
}

const sizeOf = (p: string): number => { try { return statSync(p).size; } catch { return 0; } };

/** file → file.1 → … → file.<keep>, 最老的那份被覆盖掉; 一份份 rename, 任何一步失败就抛 (调用方继续写旧文件)。 */
export const rotateFiles = (file: string, keep: number): void => {
  if (keep <= 0) { try { unlinkSync(file); } catch { /* 没有也行 */ } return; }
  for (let i = keep - 1; i >= 1; i--) {
    if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`);
  }
  renameSync(file, `${file}.1`);
};

export interface RotatingSink { write: (msg: string) => boolean; end: () => void }

/** 按大小轮转的追加写入口。
 *  轮转不丢行也不断流: 先 rename (已打开的旧 fd 跟着 inode 走到 .1, 它缓冲里没写完的行照样落进 .1), 再对原路径
 *  开一条新流并切过去, 最后才 end 旧流。pino 写的是同一个对象, 感知不到切换。
 *  rename 失败 (权限 / 磁盘) 就继续写旧文件, 隔 1MB 再试一次 —— 宁可文件大点, 不丢日志。 */
export const createRotatingSink = (file: string, opts: RotateOpts): RotatingSink => {
  const open = (): WriteStream => {
    // 同步 open 拿 fd 再交给流: 异步 open 还没落地时文件可能不存在, 紧跟着的 rename 会 ENOENT (突发写 + 轮转实测踩到)。
    const s = createWriteStream(file, { fd: openSync(file, "a") });
    // 与原来一样不吞写错误, 但别让一个流错误直接拖垮进程: 报到 stderr (service manager 的 stderr.log 能看到)。
    s.on("error", (e) => console.error(`[agentteam-daemon] log stream error (${file}): ${e.message}`));
    return s;
  };
  const due = (n: number): boolean => opts.maxBytes > 0 && n >= opts.maxBytes;
  let bytes = sizeOf(file);
  let retryAt = 0;
  // 启动时就已经超限 (旧版本留下的 36MB 以上大文件): 先轮出去, 新进程从空文件开始。
  if (due(bytes)) { try { rotateFiles(file, opts.keep); bytes = 0; } catch { retryAt = bytes + 1048576; } }
  let cur = open();
  const rotate = (): void => {
    try { rotateFiles(file, opts.keep); }
    catch (e) { retryAt = bytes + 1048576; console.error(`[agentteam-daemon] log rotate failed (${file}): ${(e as Error).message}`); return; }
    const old = cur;
    cur = open();
    bytes = 0; retryAt = 0;
    old.end();
  };
  return {
    write: (msg) => {
      if (due(bytes) && bytes >= retryAt) rotate();
      bytes += Buffer.byteLength(msg);
      return cur.write(msg);
    },
    end: () => cur.end(),
  };
};

export interface MakeLoggerOpts {
  logFile: string;
  logLevel: "trace" | "debug" | "info" | "warn" | "error";
  name: string;
  /** 缺省 50MB / 留 2 份; maxBytes=0 关掉轮转。 */
  rotate?: RotateOpts;
}

export const makeLogger = ({ logFile, logLevel, name, rotate = { maxBytes: 50 * 1048576, keep: 2 } }: MakeLoggerOpts): Logger => {
  const abs = expandHome(logFile);
  ensureDir(abs);
  const opts: LoggerOptions = { name, level: logLevel, base: { pid: process.pid } };
  return pino(opts, createRotatingSink(abs, rotate));
};
