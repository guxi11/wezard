// 冷 room 归档 (契约 §1a): 未绑定 (dm: / adhoc:)、没有开着的 duty、成员都没有未读、N 天没写的
// room, 整份账本 gzip 挪到 <stateDir>/rooms-archive/<id>.jsonl.gz, 在 index.json 记一行索引;
// 之后 boot 不载入、唤醒泵 / 看门狗 / overdue 不扫描它。按 id 访问 (RoomStore.get) 时先原样恢复再读。
//
// 账本仍是唯一事实: gz 是原文件的逐字节压缩 (sha256 校验), 索引只是派生缓存 —— 丢了从 gz 重建。
// 原子性靠顺序, 不靠锁:
//   归档: 写 <gz>.tmp + fsync → 读回校验 → (同一 tick 内) 复核没变 → rename 成 gz → 写索引 → 删原文件
//   恢复: 解压校验 → 写 <room>.jsonl.restore-tmp + fsync → rename 成原文件 → 删索引行 → 删 gz
// 任一步崩溃, boot 的 healArchive 按「原文件在 = 原文件为准」收拾 —— 永远不会两边都没有。
// 这里放纯判定 + 同步 IO 原语; 异步那一段 (读 / 压 / 写 tmp) 在 rooms.ts 的 archive() 里。
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { applyOp, emptyRoom, isBoundRoom, openDuties, whoKey, type Member, type MsgRow, type RoomKind, type RoomOp, type RoomState } from "../shared/room.js";

/** 索引里的一行: 列 / 找回一个归档 room 需要的全部, 不必解压。 */
export interface ArchiveEntry {
  id: string;
  kind?: RoomKind;
  title?: string;
  notice?: string;
  openedAt?: number;
  /** 归档时的 seq (最后一行的序号)。 */
  seq: number;
  /** 归档时的成员 (含 seen 游标), rolepage 列表与「两人再对话」找原 room 用。 */
  members: Member[];
  /** 最后一条消息 (正文截断), rolepage 预览用。 */
  last?: MsgRow;
  /** 账本行数 (非空行)。 */
  lines: number;
  /** 原文件字节数 / gz 字节数。 */
  size: number;
  gzSize: number;
  sha256: string;
  /** 原文件最后写入时刻 (mtime, ms)。 */
  lastWriteAt: number;
  archivedAt: number;
}
export interface ArchiveIndex { version: 1; rooms: Record<string, ArchiveEntry> }

export const ARCHIVE_INDEX = "index.json";
export const gzFileOf = (arcDir: string, id: string): string => join(arcDir, encodeURIComponent(id) + ".jsonl.gz");
export const restoreTmpOf = (file: string): string => file + ".restore-tmp";
export const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
export const countLines = (b: Buffer): number => b.toString("utf8").split("\n").filter((l) => l.trim()).length;

/** 为什么这个 room 现在**不能**归档; undefined = 可以。全是保守判断: 拿不准就不归。 */
export type ArchiveVeto = "bound" | "bindings" | "open-duty" | "unread" | "recent";
export const archiveVeto = (s: RoomState, mtimeMs: number, now: number, idleMs: number): ArchiveVeto | undefined => {
  // 企微群 / 单聊 / topic 帖一律不归档 (只认 dm: / adhoc: 前缀, 新前缀默认算绑定)。
  if (isBoundRoom(s.id) || !(s.id.startsWith("dm:") || s.id.startsWith("adhoc:"))) return "bound";
  if (s.bindings.size) return "bindings";
  if (openDuties(s).length) return "open-duty";
  // 任何成员的 seen 游标之后还有点了它的行 = 唤醒泵还欠它一次投递。
  if ([...s.members.values()].some((m) => s.msgs.some((r) => r.seq > m.seen && r.wake.includes(m.who.id)))) return "unread";
  const lastAt = s.msgs[s.msgs.length - 1]?.at ?? s.openedAt ?? 0;
  if (now - mtimeMs < idleMs || now - lastAt < idleMs) return "recent";
  return undefined;
};

const clip = (t: string, n: number): string => (t.length > n ? t.slice(0, n) + "…" : t);

export const entryOf = (s: RoomState, o: { raw: Buffer; gzSize: number; sum: string; mtimeMs: number; now: number }): ArchiveEntry => {
  const last = s.msgs[s.msgs.length - 1];
  return {
    id: s.id,
    ...(s.kind ? { kind: s.kind } : {}),
    ...(s.title ? { title: s.title } : {}),
    ...(s.notice ? { notice: s.notice } : {}),
    ...(s.openedAt ? { openedAt: s.openedAt } : {}),
    seq: s.seq,
    members: [...s.members.values()],
    ...(last ? { last: { ...last, text: clip(last.text ?? "", 200) } } : {}),
    lines: countLines(o.raw),
    size: o.raw.length,
    gzSize: o.gzSize,
    sha256: o.sum,
    lastWriteAt: Math.round(o.mtimeMs),
    archivedAt: o.now,
  };
};

/** 索引行 → 只够列表用的轻状态 (成员 + 最后一行)。**绝不**当真状态用: 判定 / 写入一律走 get (会先恢复)。 */
export const liteState = (e: ArchiveEntry): RoomState => {
  const s = emptyRoom(e.id);
  if (e.kind) s.kind = e.kind;
  if (e.title) s.title = e.title;
  if (e.notice) s.notice = e.notice;
  if (e.openedAt) s.openedAt = e.openedAt;
  s.seq = e.seq;
  for (const m of e.members) s.members.set(whoKey(m.who), m);
  if (e.last) { s.msgs.push(e.last); s.byId.set(e.last.id, e.last); }
  return s;
};

// ── 同步 IO 原语 ──────────────────────────────────────────────────────

export const fsyncDir = (dir: string): void => {
  try { const fd = openSync(dir, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* 有的平台不许 fsync 目录: 尽力而为 */ }
};

/** tmp + fsync + rename: 读者只会看到旧的或新的整份。 */
export const writeDurableSync = (path: string, data: Buffer | string): void => {
  const tmp = path + ".tmp";
  const fd = openSync(tmp, "w");
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
};

export const writeIndexSync = (arcDir: string, idx: ArchiveIndex): void => {
  writeDurableSync(join(arcDir, ARCHIVE_INDEX), JSON.stringify(idx, null, 1) + "\n");
  fsyncDir(arcDir);
};

/** gz → 它能折出的索引行 (索引丢了 / 坏了时重建用)。 */
const rebuildEntry = (arcDir: string, id: string, now: number, mtimeMs: number): ArchiveEntry => {
  const gz = readFileSync(gzFileOf(arcDir, id));
  const raw = gunzipSync(gz);
  const st = raw.toString("utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as RoomOp).reduce(applyOp, emptyRoom(id));
  return entryOf(st, { raw, gzSize: gz.length, sum: sha256(raw), mtimeMs, now });
};

export interface HealReport { index: ArchiveIndex; fixed: string[] }

/** boot 自愈: 收拾半完成的归档 / 恢复, 让「原文件 / gz + 索引行」两者恰有其一。
 *  原文件在 = 它为准 (gz 与索引行删掉; 归档还没提交完, 或恢复已经落盘)。 */
export const healArchive = (arcDir: string, roomsDir: string, now = Date.now()): HealReport => {
  mkdirSync(arcDir, { recursive: true });
  const fixed: string[] = [];
  const roomFileOf = (id: string): string => join(roomsDir, encodeURIComponent(id) + ".jsonl");
  let idx: ArchiveIndex = { version: 1, rooms: {} };
  let dirty = false;
  const idxPath = join(arcDir, ARCHIVE_INDEX);
  if (existsSync(idxPath)) {
    try {
      const j = JSON.parse(readFileSync(idxPath, "utf8")) as ArchiveIndex;
      if (j?.version === 1 && j.rooms && typeof j.rooms === "object") idx = j;
      else throw new Error("形状不对");
    } catch (e) { fixed.push("索引读不出, 从 gz 重建: " + (e instanceof Error ? e.message : String(e))); dirty = true; }
  }
  for (const f of readdirSync(arcDir)) if (f.endsWith(".tmp")) { try { unlinkSync(join(arcDir, f)); fixed.push("删半截临时文件 " + f); } catch { /* 下次 */ } }
  for (const f of readdirSync(roomsDir)) if (f.endsWith(".restore-tmp")) { try { unlinkSync(join(roomsDir, f)); fixed.push("删半截恢复文件 " + f); } catch { /* 下次 */ } }
  const gzIds = readdirSync(arcDir).filter((f) => f.endsWith(".jsonl.gz")).map((f) => decodeURIComponent(f.slice(0, -".jsonl.gz".length)));
  for (const id of gzIds) {
    if (existsSync(roomFileOf(id))) {
      try { unlinkSync(gzFileOf(arcDir, id)); } catch { /* 下次 */ }
      if (idx.rooms[id]) { delete idx.rooms[id]; dirty = true; }
      fixed.push("原文件还在, 丢掉 gz: " + id);
      continue;
    }
    if (!idx.rooms[id]) {
      try { idx.rooms[id] = rebuildEntry(arcDir, id, now, now); dirty = true; fixed.push("补索引行: " + id); }
      catch (e) { fixed.push("gz 读不出, 留在原地不入索引: " + id + " (" + (e instanceof Error ? e.message : String(e)) + ")"); }
    }
  }
  const have = new Set(gzIds);
  for (const id of Object.keys(idx.rooms)) {
    if (have.has(id)) continue;
    delete idx.rooms[id]; dirty = true;
    fixed.push(existsSync(roomFileOf(id)) ? "已恢复, 删残留索引行: " + id : "索引行没有对应 gz (数据不在归档里): " + id);
  }
  if (dirty) writeIndexSync(arcDir, idx);
  return { index: idx, fixed };
};
