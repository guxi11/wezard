// 类公告栏: 同一个类 (classes.ts) 的多个实例之间的「顺手捎一句」。
//
// 类记忆 (wizard_remember self → ClassRecord.memory) 只在宪章渲染时进上下文, 正在跑的兄弟
// 实例要等到下一次 /clear 才看得到; notices 信箱又是读一次即清、只在内存。公告栏补的是
// 「活跃实例下一次读消息时一定拿到」:
//
//   写: wizard_remember({scope:"class"}) → 每类一份 jsonl (`memory/classes/<类 id>.jsonl`),
//       daemon 单写、每行 fsync, seq 进程内递增。
//   读: 每个实例一个游标 (target → {cls, seq})。任何一次注入的尾巴 (noticeSuffixFor) 挂上
//       游标之后、未过期、不是自己写的那些 (`<system-reminder agentteam="bulletin">`);
//       新会话的宪章带全部未过期公告。
//   推进: 渲染时只「暂存」(stage), 注入确认成功 (injectText r.ok) 时看真正贴进去的文本里有没有
//       那一段, 有才把游标推到它的 seq —— 贴失败 / 被丢弃的宪章 (resume 时上下文里已有) 下次照发。
//
// 新会话: 宪章带全部未过期公告 (同样暂存, 随宪章 preamble 贴进去才推进); 同一次注入的尾巴跳过
// preamble 里已有的行。
//
// 过期固定 BULLETIN_TTL_MS; 尾巴最多挂 BULLETIN_TAIL_MAX 条 (更早的未读一并读过, 指路文件)。
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { renderReminder } from "../shared/reminder.js";
import type { JsonMap } from "../shared/json-map-store.js";

export const BULLETIN_TTL_MS = 7 * 24 * 3600_000;
export const BULLETIN_TAIL_MAX = 5;
export const BULLETIN_CHARTER_MAX = 10;
export const BULLETIN_TEXT_MAX = 600;

export interface Bulletin {
  seq: number;
  at: number;
  /** 发布者名字 (不带点), 给模型看。 */
  by: string;
  /** 发布者 target: 自己发的不回给自己。 */
  from: string;
  text: string;
}

/** 一个实例所属的类; 不是类实例 = undefined。 */
export interface ClassRef { id: string; name: string }

/** 游标: 换了类 (cls 不同) 就当从没读过。 */
export interface BulletinSeen { cls: string; seq: number }

// ── 纯函数 ────────────────────────────────────────────────────────────

/** jsonl → 行; 坏行 (撕裂的尾巴 / 手改坏的) 跳过。 */
export const parseBulletins = (raw: string): Bulletin[] =>
  raw.split("\n").flatMap((l) => {
    try {
      const b = JSON.parse(l) as Bulletin;
      return Number.isSafeInteger(b?.seq) && typeof b.text === "string" ? [b] : [];
    } catch {
      return [];
    }
  });

export const activeOf = (rows: readonly Bulletin[], now: number): Bulletin[] => rows.filter((b) => now - b.at < BULLETIN_TTL_MS);

/** 游标之后、未过期、不是 `self` 写的。 */
export const unreadOf = (rows: readonly Bulletin[], cursor: number, self: string, now: number): Bulletin[] =>
  activeOf(rows, now).filter((b) => b.seq > cursor && b.from !== self);

/** 正文里的闭合标签会提前截断 reminder / 宪章 preamble: 写入时就中和掉 (与 charterPreamble 同一手法)。 */
export const cleanBulletinText = (s: string): string =>
  s.trim().replace(/<\/(system-reminder|pasted_content)/g, "<\\/$1").slice(0, BULLETIN_TEXT_MAX);

const line = (b: Bulletin): string => `- [${new Date(b.at).toISOString().slice(0, 16).replace("T", " ")}] ${b.by}: ${b.text}`;

/** 尾巴块: 最新的 BULLETIN_TAIL_MAX 条, 更早的只报个数。 */
export const renderBulletinTail = (cls: string, rows: readonly Bulletin[], path: string): string => {
  const shown = rows.slice(-BULLETIN_TAIL_MAX);
  const more = rows.length - shown.length;
  return renderReminder({ agentteam: "bulletin" }, [
    `类 \`${cls}\` 的其他实例发的公告 (FYI, 不用回; 要对方作答走 room):`,
    ...shown.map(line),
    ...(more > 0 ? [`…(+${more} 条更早的, 全文见 \`${path}\`)`] : []),
  ]);
};

/** 宪章段落 (未过期的最新 BULLETIN_CHARTER_MAX 条); 没有 = []。 */
export const renderBulletinCharter = (rows: readonly Bulletin[]): string[] =>
  rows.length ? rows.slice(-BULLETIN_CHARTER_MAX).map(line) : [];

// ── 有状态的壳 ────────────────────────────────────────────────────────

export interface BulletinBoard {
  /** 发一条; 调用方不是类实例 → undefined。 */
  post: (target: string, by: string, text: string) => Bulletin | undefined;
  /** 这一次注入的尾巴 ("" = 没有未读), 并暂存待确认。`carried` = 同一次注入里已有的文本
   *  (宪章 preamble + 正文): 里面已经有的那几行不再挂 —— 新会话的首条注入宪章与尾巴不重复。 */
  tail: (target: string, carried?: string) => string;
  /** 宪章要带的公告行, 并暂存待确认 (`stage: false` = 只看不暂存, 如 config_set 的前后对比)。 */
  charter: (target: string, stage?: boolean) => string[];
  /** 注入确认成功: 暂存里出现在 `pasted` 中的那些推进游标。 */
  commit: (target: string, pasted: string) => void;
}

/** 追加一行并 fsync。`raw` = 追加前的全文: 尾巴是撕裂的半行就先补换行, 别把新行粘在它后面一起坏掉。 */
const appendSynced = (path: string, raw: string, row: object): void => {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "a");
  try {
    writeSync(fd, `${raw && !raw.endsWith("\n") ? "\n" : ""}${JSON.stringify(row)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

const readRaw = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};
const readRows = (path: string): Bulletin[] => parseBulletins(readRaw(path));

export const createBulletinBoard = (o: {
  classOf: (target: string) => ClassRef | undefined;
  pathOf: (classId: string) => string;
  seen: JsonMap<BulletinSeen>;
  now?: () => number;
}): BulletinBoard => {
  const now = o.now ?? Date.now;
  // 暂存: 每个 target 的尾巴 / 宪章各一份, 新渲染覆盖旧的。
  const staged = new Map<string, Map<"tail" | "charter", { text: string; cls: string; seq: number }>>();
  const cursorOf = (t: string, cls: string): number => {
    const s = o.seen.get(t);
    return s && s.cls === cls ? s.seq : 0;
  };
  const stage = (t: string, kind: "tail" | "charter", text: string, cls: string, seq: number): void => {
    const m = staged.get(t) ?? new Map();
    m.set(kind, { text, cls, seq });
    staged.set(t, m);
  };
  const unstage = (t: string, kind: "tail" | "charter"): void => void staged.get(t)?.delete(kind);
  return {
    post: (target, by, text) => {
      const cls = o.classOf(target);
      const body = cleanBulletinText(text);
      if (!cls || !body) return undefined;
      const path = o.pathOf(cls.id);
      const raw = readRaw(path);
      const seq = parseBulletins(raw).reduce((n, b) => Math.max(n, b.seq), 0) + 1;
      const row: Bulletin = { seq, at: now(), by, from: target, text: body };
      appendSynced(path, raw, row);
      return row;
    },
    tail: (target, carried = "") => {
      const cls = o.classOf(target);
      const unread = cls ? unreadOf(readRows(o.pathOf(cls.id)), cursorOf(target, cls.id), target, now()) : [];
      const rows = unread.filter((b) => !carried.includes(line(b)));
      if (!cls || !rows.length) { unstage(target, "tail"); return ""; }
      const text = renderBulletinTail(cls.name, rows, o.pathOf(cls.id));
      stage(target, "tail", text, cls.id, rows.at(-1)!.seq);
      return text;
    },
    charter: (target, doStage = true) => {
      const cls = o.classOf(target);
      if (!cls) return [];
      const all = readRows(o.pathOf(cls.id));
      const lines = renderBulletinCharter(activeOf(all, now()));
      // 读过的推到账本头: 过期的、自己写的也算读过, 否则下一条尾巴又从它们后面算起 —— 无害, 但推到头最省事。
      if (doStage && lines.length) stage(target, "charter", lines.join("\n"), cls.id, all.at(-1)!.seq);
      return lines;
    },
    commit: (target, pasted) => {
      const m = staged.get(target);
      if (!m) return;
      for (const [kind, s] of m) {
        if (!pasted.includes(s.text)) continue;
        if (s.seq > cursorOf(target, s.cls)) o.seen.set(target, { cls: s.cls, seq: s.seq });
        m.delete(kind);
      }
      if (!m.size) staged.delete(target);
    },
  };
};
