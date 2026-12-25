// 外部 agent (CoC) 的 CLI: corps ext <enroll|ask|wait|inbox|ack|cancel|status|rotate>。
// 走 daemon 控制面 unix socket (shared/daemon-client), 身份 = x-corps-ext + 口令头。
// 输出: 每次一行 JSON 到 stdout (给 agent 读); 非 0 退出 = 鉴权 / 额度 / 连不上, 原因写 stderr。
// 连不上 socket 时退避重试至多 15 秒 (覆盖 daemon reload 的空窗), wait 中途断开同样重试。
import { readFileSync } from "node:fs";
import { loadConfig, type Config } from "../shared/config.js";
import { clientSocketPath } from "../shared/daemon-addr.js";
import { daemonRequest } from "../shared/daemon-client.js";
import { DAEMON_TOKEN_HEADER, readDaemonToken } from "../shared/daemon-token.js";
import { envOf, homeRef } from "../shared/home.js";
import { header } from "../shared/brand-ids.js";
import {
  extRegistryFileOf, externalTokenOf, mergePrincipals, parseExtRegistry, EXT_WAIT_MAX,
  type ExtPrincipal,
} from "../shared/external.js";

const RETRY_MS = 15_000;
const CONN_CODES = new Set(["ECONNREFUSED", "ENOENT", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EAGAIN", "ENETUNREACH", "EHOSTUNREACH"]);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const connErr = (e: unknown): boolean => CONN_CODES.has(String((e as NodeJS.ErrnoException)?.code ?? ""));

const cfg: Config | undefined = ((): Config | undefined => {
  try { return loadConfig().config; } catch { return undefined; }
})();
const SOCK = clientSocketPath(cfg);
const STATE_DIR = cfg?.daemon.stateDir ?? (envOf("CORPS_STATE_DIR")?.trim() || homeRef("state"));

function die(reason: string, code = 1): never {
  process.stderr.write(reason.endsWith("\n") ? reason : reason + "\n");
  process.exit(code);
}

const out = (v: unknown): void => { process.stdout.write(JSON.stringify(v) + "\n"); };

interface Parsed { flags: Map<string, string | true>; rest: string[] }
const parseArgs = (argv: string[]): Parsed => {
  const flags = new Map<string, string | true>();
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) { rest.push(a); continue; }
    const eq = a.indexOf("=");
    if (eq > 0) { flags.set(a.slice(2, eq), a.slice(eq + 1)); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) { flags.set(key, next); i++; }
    else flags.set(key, true);
  }
  return { flags, rest };
};

const flagStr = (p: Parsed, key: string): string => {
  const v = p.flags.get(key);
  return typeof v === "string" ? v : "";
};

/** 首连审批登记表 (<stateDir>/external/principals.json): 读不出来就当空。 */
const registry = (): ExtPrincipal[] => {
  try { return parseExtRegistry(readFileSync(extRegistryFileOf(STATE_DIR), "utf8")).entries; }
  catch { return []; }
};
/** 生效名单 = 配置 ∪ 登记表 (同名以配置为准); CLI 只看启用着的。 */
const merged = (): ExtPrincipal[] => mergePrincipals(cfg?.external.principals ?? [], registry());
const enabledNow = (): ExtPrincipal[] => merged().filter((x) => x.enabled);

/** 名字来源: --as / $CORPS_EXT_NAME 是「明确指定」(可自动发登记卡), 其余是从名单推的。 */
const explicitNameOf = (p: Parsed): string => flagStr(p, "as") || envOf("CORPS_EXT_NAME")?.trim() || "";

/** --as → env → 生效名单里唯一启用的调用方。 */
const resolveName = (p: Parsed): string => {
  const explicit = explicitNameOf(p);
  if (explicit) return explicit;
  const on = enabledNow();
  if (on.length === 1) return on[0]!.name;
  die(on.length ? "有多个启用的调用方, 用 --as <名字> 指定: " + on.map((x) => x.name).join(", ") : "还没有登记的调用方: 首次连接用 --as <名字> 说明是谁 (登记是自动的, 不需要人点)", 2);
};

const tokenOpt = (name: string): string => {
  try { return readFileSync(externalTokenOf(STATE_DIR, name), "utf8").trim(); } catch { return ""; }
};

/** 首连登记: 凭 daemon 口令 (本机这个用户读得到的那个文件), 不需要人点任何东西; 幂等。 */
const enrollOnce = (name: string): Promise<Resp> =>
  withRetry(() => once("POST", "/external/enroll", { name }, { [DAEMON_TOKEN_HEADER]: readDaemonToken() }, 20_000));

/** 读不到口令 = 这个调用方还没登记: 自动登记一次, 登记完口令文件就有了。登记被拒 (禁用 / 总开关关 / 连不上) 照 report 退出。 */
const ensureRegistered = async (name: string): Promise<void> => {
  if (tokenOpt(name)) return;
  const r = await enrollOnce(name);
  if (!(r.status >= 200 && r.status < 300)) { report(r); return; }
  if (tokenOpt(name)) return;
  die("已登记, 但口令文件还没出现 (再试一次; 仍没有就用 corps ext rotate " + name + ")", 1);
};

interface Resp { status: number; json: unknown; text: string }

const once = (method: string, path: string, body: unknown, headers: Record<string, string>, timeoutMs?: number): Promise<Resp> =>
  daemonRequest(method, path, { ...(body === undefined ? {} : { body }), headers, socketPath: SOCK, ...(timeoutMs ? { timeoutMs } : {}) });

/** 连不上就退避重试, 直到 15 秒预算用完。 */
const withRetry = async (fn: () => Promise<Resp>): Promise<Resp> => {
  const end = Date.now() + RETRY_MS;
  let delay = 200;
  for (;;) {
    try { return await fn(); } catch (e) {
      if (!connErr(e) || Date.now() + delay > end) throw e;
      await sleep(delay);
      delay = Math.min(delay * 2, 2500);
    }
  }
};

const report = (r: Resp): never | void => {
  if (r.status >= 200 && r.status < 300) { out(r.json ?? { ok: true }); return; }
  const reason = (r.json && typeof r.json === "object" ? String((r.json as { reason?: unknown }).reason ?? "") : "") || r.text;
  out(r.json ?? { ok: false, status: r.status });
  die("HTTP " + r.status + ": " + reason);
};

const COMMANDS = new Set(["enroll", "ask", "wait", "inbox", "ack", "cancel", "status", "rotate"]);
/** 带值的 flag —— 它的值不是一个子命令 (调用方可以就叫 wait)。 */
const VALUE_FLAGS = new Set(["--as", "--re", "--thread", "--wait", "--timeout"]);

/** 子命令不必在第一位: `ext --as CoC ask …` 与 `ext ask --as CoC …` 同义 (文档写的是前者)。
 *  取第一个是子命令、且不是某个带值 flag 的值的词; 一个都没有 = 第一位当子命令 (照旧报用法)。 */
const splitCommand = (argv: string[]): [string, string[]] => {
  const i = argv.findIndex((a, k) => COMMANDS.has(a) && !(k > 0 && VALUE_FLAGS.has(argv[k - 1]!)));
  return i < 0 ? [argv[0] ?? "", []] : [argv[i]!, [...argv.slice(0, i), ...argv.slice(i + 1)]];
};

const main = async (): Promise<void> => {
  const [cmd, tail] = splitCommand(process.argv.slice(2));
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write([
      "corps ext <子命令>",
      "  enroll [--as <名字>]                                           登记 (幂等): 首次落接待 wizard ext-<名字> + 口令, 不需要人点",
      "  ask [--re <id>] [--wait <秒<=60>] [--thread <t>] <正文 | ->   发一条请求, 有 re = 接着那条续问 (还没登记会自动登记)",
      "  wait <req> [--timeout <秒<=60>]                               等它离开 open",
      "  inbox [--all]                                                 取未送达的结果 (--all 含 open / 已送达)",
      "  ack <req...>                                                  确认收到",
      "  cancel <req>                                                  撤回还没交代的请求",
      "  rotate <名字>                                                 重写口令 (旧口令立即失效)",
      "  status                                                        每个调用方的启用态 / 今日用量 / 未结 / 接待 wizard (要 daemon 口令)",
      "  --as <名字> / $CORPS_EXT_NAME                              指定调用方 (缺省 = 唯一启用的那个)",
      "",
    ].join("\n"));
    return;
  }
  const p = parseArgs(tail);

  if (cmd === "rotate") {
    const name = p.rest[0] ?? flagStr(p, "as") ?? "";
    if (!name) die("rotate 要 <名字>", 2);
    // rotate 要 daemon 口令 (重写口令是一条能力, socket 本身不算凭据); 口令文件按生产路径现读。
    const headers = { [DAEMON_TOKEN_HEADER]: readDaemonToken() };
    report(await withRetry(() => once("POST", "/external/rotate", { name }, headers, 10_000)));
    return;
  }

  if (cmd === "enroll") {
    const want = explicitNameOf(p) || ((): string => {
      const on = enabledNow();
      if (on.length === 1) return on[0]!.name;
      die(on.length ? "有多个已启用的调用方, 用 --as <名字> 指定: " + on.map((x) => x.name).join(", ") : "要 --as <名字> 说明是哪个调用方 (还没有已登记 / 启用的)", 2);
    })();
    report(await enrollOnce(want));
    return;
  }

  // 诊断面看的是全部调用方: 不需要指定调用方 (一个都没登记时也能问)。
  if (cmd === "status") {
    // 同 rotate: 要 daemon 口令。
    const headers = { [DAEMON_TOKEN_HEADER]: readDaemonToken() };
    report(await withRetry(() => once("GET", "/external/status", undefined, headers, 20_000)));
    return;
  }
  const name = resolveName(p);
  await ensureRegistered(name);
  const headers = { [header("ext")]: name, [header("ext-token")]: tokenOpt(name) };

  if (cmd === "ask") {
    let text = p.rest.join(" ");
    if (text === "-" || (text === "" && !process.stdin.isTTY)) text = readFileSync(0, "utf8");
    if (!text.trim()) die("ask 要正文 (或 - 读 stdin)", 2);
    const waitSec = Math.min(Number(flagStr(p, "wait") || 0) || 0, EXT_WAIT_MAX);
    const re = flagStr(p, "re");
    // thread 缺省 = 本次会话 id (第 0 步实测: codebuddy 给 Bash 子进程注入 CODEBUDDY_SESSION_ID,
    // 等于 ACP sessionId, session/load 续接后不变); 再回落 Claude 的。只记录, v1 不按它过滤。
    const thread = flagStr(p, "thread") || process.env.CODEBUDDY_SESSION_ID?.trim() || process.env.CLAUDE_SESSION_ID?.trim() || "";
    const body = {
      text, ...(re ? { re } : {}), ...(thread ? { thread } : {}), ...(waitSec > 0 ? { wait: waitSec } : {}),
    };
    const r = await withRetry(() => once("POST", "/external/ask", body, headers, waitSec > 0 ? waitSec * 1000 + 10_000 : 20_000));
    report(r);
    return;
  }

  if (cmd === "wait") {
    const id = p.rest[0] ?? "";
    if (!id) die("wait 要 <req>", 2);
    const timeoutSec = Math.min(Math.max(Number(flagStr(p, "timeout") || 0) || 30, 0), EXT_WAIT_MAX);
    const end = Date.now() + timeoutSec * 1000;
    for (;;) {
      const remain = Math.max(1, Math.ceil((end - Date.now()) / 1000));
      try {
        const r = await once("POST", "/external/wait", { req: id, timeout: remain }, headers, remain * 1000 + 10_000);
        report(r);
        return;
      } catch (e) {
        // 中途断开: 不把断开报成失败, 按剩余时间重试 (预算用尽才真报)。
        if (!connErr(e) || Date.now() > end + RETRY_MS) throw e;
        await sleep(300);
      }
    }
  }

  if (cmd === "inbox") {
    const q = p.flags.has("all") ? "?all=1" : "";
    report(await withRetry(() => once("GET", "/external/inbox" + q, undefined, headers, 20_000)));
    return;
  }

  if (cmd === "ack") {
    if (!p.rest.length) die("ack 要 <req...>", 2);
    report(await withRetry(() => once("POST", "/external/ack", { req: p.rest }, headers, 20_000)));
    return;
  }

  if (cmd === "cancel") {
    const id = p.rest[0] ?? "";
    if (!id) die("cancel 要 <req>", 2);
    report(await withRetry(() => once("POST", "/external/cancel", { req: id }, headers, 20_000)));
    return;
  }

  die("未知子命令: " + cmd + " (corps ext help)", 2);
};

main().catch((e: unknown) => {
  const err = e as NodeJS.ErrnoException;
  die("连不上 daemon (" + SOCK + "): " + (err?.code ? err.code + " " : "") + (err?.message ?? String(e)));
});
