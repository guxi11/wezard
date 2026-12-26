// 一条账的「题」与「交代摘要」—— 纯文本 → 人话, 给 rolepage 的树节点 / 房里派活·回复行用。
// 题不再是正文头 60 个字符 (常常是 JSON 或 「人在 a519e283.308 说 (你在 dm 里看不到, 原话):」 这类转述头), 而是第一句话;
// 交代摘要从回复正文里取: 第一句 + commit + ARTIFACT 路径。全是正则 / 切句, 抓不到就是空, 不猜。
import { clipLine } from "./std.js";

const stripMd = (t: string): string => t.replace(/[`*_~|#>]/g, "");

// 句末: 中英文句号 / 叹问号 / 分号; 英文句点必须后跟空白或结尾 (v1.2.3 / a.b 不切)。
const SENTENCE_END = /[。！？!?；;]|\.(?=\s|$)/;
const MIN_TITLE = 10;
const TITLE_MAX = 56;

/** 转述头: 「人在 a519e283.308 说 (你在 dm 里看不到, 原话): 」 / 「人 (a519e283.310) 问: 」 —— 整段剥掉, 留下人真正说的话。 */
const RELAY_HEAD = /^人(?:\s|在|\()[^:：\n]{0,100}[:：]\s*/;
const OPEN_QUOTE = /^[「『"'“‘]+/;
const CLOSE_QUOTE = /[」』"'”’]+$/;

const jsonKeys = (s: string): string[] => [...s.matchAll(/"([^"\n]{1,24})"\s*:/g)].map((m) => m[1]!).slice(0, 3);

/** 题: 从第一句起累加, 直到够长 (MIN_TITLE) —— 「看着挺不错。现在再…」 这种寒暄开头, 不能只留寒暄。 */
export const firstSentence = (text: string, max = TITLE_MAX): string => {
  const line = stripMd(text).split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const take = (rest: string, acc: string): string => {
    const m = SENTENCE_END.exec(rest);
    const head = (m ? rest.slice(0, m.index) : rest).trim();
    const next = m ? rest.slice(m.index + m[0].length).trim() : "";
    const joined = acc ? `${acc} ${head}` : head;
    return joined.length >= MIN_TITLE || !next ? joined : take(next, joined);
  };
  return clipLine(take(line, ""), max);
};

export const dutyTitle = (text: string): string => {
  const t = text.trim();
  if (/^[{[]/.test(t)) {
    const ks = jsonKeys(t);
    return ks.length ? `数据 · ${ks.join(", ")}` : "数据";
  }
  const unwrapped = t.replace(RELAY_HEAD, "").replace(OPEN_QUOTE, "").replace(CLOSE_QUOTE, "");
  return firstSentence(unwrapped || t);
};

// ── 交代摘要 ─────────────────────────────────────────────────────────

export interface CloseBrief {
  /** 回复的第一句话 (不含 ARTIFACT 行)。 */
  line: string;
  /** 回复里点名的 commit (短 sha, 去重); 只认「commit / sha / 提交」后面跟着的十六进制。 */
  commits: string[];
  /** `ARTIFACT: <路径>` 行里的路径 (去重)。 */
  artifacts: string[];
}

const SHA = /\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g;
const COMMIT_MENTION = /(?:commits?|sha|提交|推了?)[\s:：]*((?:\b[0-9a-f]{7,40}\b[\s,，、/和与+]*)+)/gi;
const ARTIFACT_LINE = /^\s*ARTIFACT\s*[:：]\s*(\S+)/gim;
const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)];

export const closeBrief = (text: string): CloseBrief => {
  const commits = uniq([...text.matchAll(COMMIT_MENTION)].flatMap((m) => [...m[1]!.matchAll(SHA)].map((s) => s[0].slice(0, 7))));
  const artifacts = uniq([...text.matchAll(ARTIFACT_LINE)].map((m) => m[1]!.replace(/[,，;；。)）]+$/, "")));
  const body = text.split("\n").filter((l) => !/^\s*ARTIFACT\s*[:：]/i.test(l)).join("\n");
  return { line: firstSentence(body, 90), commits, artifacts };
};
