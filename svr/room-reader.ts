// svr 的 room 账本只读读者: 按 (mtime, size, ino) 缓存每个 room 的折叠结果, 未变的零成本, 变了才重读;
// 条目数与字节数双上限的 LRU (本机 3.7GB 内存, 缓存不能随账本无界涨)。认得冷 room 归档: 归档的 room
// 以索引里的轻状态列出 (不载入), 按 id 打开时**只读**解压折出 (不恢复 —— 恢复是 daemon 的写操作)。
//
// 为什么不是增量 parse: 账本只追加, 可以从旧 offset 续折, 但撕裂尾行 / 中段坏行 / 换 inode 的判定会
// 让「相同输入相同输出」更难保证; 命中率上 (mtime,size) 已经把「没变的 room」全部免掉, 变的只有活跃的几份。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import type { RoomReader } from "../shared/chat-http.js";
import { applyOp, emptyRoom, type RoomOp, type RoomState } from "../shared/room.js";
import { ARCHIVE_INDEX, gzFileOf, liteState, sha256, type ArchiveIndex } from "../daemon/room-archive.js";

export interface LedgerReaderOpts {
  /** 缓存最多几个 room (默认 1024)。 */
  maxEntries?: number;
  /** 缓存里账本原文字节数之和的上限 (默认 16MB; 折出的 heap 约为它的 2.5 倍)。 */
  maxBytes?: number;
  /** 归档目录; 缺省 = 账本目录同级的 rooms-archive。 */
  archiveDir?: string;
}
export interface LedgerStats { entries: number; bytes: number; hits: number; reads: number; gzReads: number; evictions: number }
export type LedgerReader = RoomReader & { stats: () => LedgerStats };

interface Entry { sig: string; size: number; state: RoomState }

/** 撕裂的尾行 (daemon 写一半) 丢掉; 中段坏行也不该让整张图消失 (这是只读视图)。 */
const fold = (id: string, raw: string): RoomState =>
  raw.split("\n").reduce((st, ln) => {
    if (!ln.trim()) return st;
    try { return applyOp(st, JSON.parse(ln) as RoomOp); } catch { return st; }
  }, emptyRoom(id));

export const createLedgerReader = (dir: string, serves?: RoomReader["serves"], opts: LedgerReaderOpts = {}): LedgerReader => {
  const maxEntries = opts.maxEntries ?? 1024;
  const maxBytes = opts.maxBytes ?? 16 * 1024 * 1024;
  const arcDir = opts.archiveDir ?? join(dirname(dir), "rooms-archive");
  const cache = new Map<string, Entry>();   // Map 的插入序 = LRU 序: 命中时删了重插
  let bytes = 0;
  const st: LedgerStats = { entries: 0, bytes: 0, hits: 0, reads: 0, gzReads: 0, evictions: 0 };

  const put = (id: string, e: Entry): RoomState => {
    const prev = cache.get(id);
    if (prev) { bytes -= prev.size; cache.delete(id); }
    cache.set(id, e); bytes += e.size;
    // 刚放进去的这条永远留着: 单份比上限还大也得能读。
    for (const [k, v] of cache) {
      if (cache.size <= maxEntries && bytes <= maxBytes) break;
      if (k === id) break;
      cache.delete(k); bytes -= v.size; st.evictions++;
    }
    return e.state;
  };
  const touch = (id: string, e: Entry): RoomState => { cache.delete(id); cache.set(id, e); st.hits++; return e.state; };

  // 归档索引: 同样按 (mtime,size) 缓存, 坏了 / 没有 = 没有归档 (只读视图, 不修)。
  let idx: { sig: string; rooms: ArchiveIndex["rooms"]; lite: RoomState[] } = { sig: "", rooms: {}, lite: [] };
  const index = (): typeof idx => {
    const file = join(arcDir, ARCHIVE_INDEX);
    let sig: string;
    try { const s = statSync(file); sig = `${s.mtimeMs}:${s.size}:${s.ino}`; } catch { return idx = { sig: "", rooms: {}, lite: [] }; }
    if (sig === idx.sig) return idx;
    try {
      const j = JSON.parse(readFileSync(file, "utf8")) as ArchiveIndex;
      if (j?.version !== 1 || !j.rooms || typeof j.rooms !== "object") throw new Error("形状不对");
      return idx = { sig, rooms: j.rooms, lite: Object.values(j.rooms).map(liteState) };
    } catch { return idx = { sig: "", rooms: {}, lite: [] }; }
  };

  const fromFile = (id: string): RoomState | undefined => {
    const file = join(dir, encodeURIComponent(id) + ".jsonl");
    let sig: string, size: number;
    try { const s = statSync(file); sig = `${s.mtimeMs}:${s.size}:${s.ino}`; size = s.size; } catch { return undefined; }
    const hit = cache.get(id);
    if (hit?.sig === sig) return touch(id, hit);
    let raw: string;
    try { raw = readFileSync(file, "utf8"); } catch { return undefined; }
    st.reads++;
    return put(id, { sig, size: Buffer.byteLength(raw), state: fold(id, raw) });
  };

  /** 归档 room 只读折出: 校验和对不上 / 读不出 = 明确报错 (409 带原因), 不猜。 */
  const fromArchive = (id: string): RoomState | undefined => {
    const ent = index().rooms[id];
    if (!ent) return undefined;
    const sig = "gz:" + ent.sha256;
    const hit = cache.get(id);
    if (hit?.sig === sig) return touch(id, hit);
    let rawBuf: Buffer;
    try { rawBuf = gunzipSync(readFileSync(gzFileOf(arcDir, id))); }
    catch (e) {
      // gz 刚被 daemon 恢复掉了 (原文件已落盘、gz 已删): 回头再读一次原文件。
      const again = fromFile(id);
      if (again) return again;
      throw new Error(`room ${id} 已归档, svr 读不出归档 (${String(e)}), 需 daemon 恢复`);
    }
    if (sha256(rawBuf) !== ent.sha256) throw new Error(`room ${id} 已归档, 归档校验和不符, 需 daemon 恢复`);
    st.gzReads++;
    return put(id, { sig, size: rawBuf.length, state: fold(id, rawBuf.toString("utf8")) });
  };

  return {
    ...(serves ? { serves } : {}),
    ids: () => {
      try {
        return readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => decodeURIComponent(f.slice(0, -6)));
      } catch { return []; }
    },
    // 原文件优先: 归档提交到一半 (gz 与原文件并存) 时原文件为准, 与 daemon 的自愈同一规则。
    get: (id: string): RoomState | undefined => fromFile(id) ?? fromArchive(id),
    archived: () => index().lite,
    stats: () => ({ ...st, entries: cache.size, bytes }),
  };
};
