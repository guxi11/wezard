import assert from "node:assert/strict";
import { externalImportsPrompt } from "../shared/workspace-trust.js";

// Claude Code v2.1.331 启动期「Allow external CLAUDE.md file imports?」框的真屏
// (2026-12-08, tclaude 包裹的原生二进制, 200x60)。触发源是祖先链上的
// ~/.claude/rules 软链; 这里只验形状识别 —— 按不按键由 spawn-tmux 按
// wrc.externalImports.allow 决定。
const screen = `CLAUDE_CONFIG_DIR=/Users/zyy/.tclaude /Users/zyy/.tclaude/tcli/runtime/claude-code-2.1.331/claude
────────────────────────────────────────────────────────────────────────────────
  Allow external CLAUDE.md file imports?

  This project's CLAUDE.md or .claude/rules imports files outside the current working directory. Never allow this for third-party repositories.

  External imports:
    /Users/zyy/develop/Guxi11/aiconfig/rules/chat.md
    /Users/zyy/develop/Guxi11/aiconfig/rules/code.md

  Important: Only use Claude Code with files you trust. Accessing untrusted files may pose security risks https://code.claude.com/docs/en/security

  ❯ No, disable external imports
    Yes, allow external imports

  Enter to confirm · Esc to cancel`;

assert.equal(externalImportsPrompt(screen)?.choice, 1);
assert.equal(externalImportsPrompt(screen)?.selected, 0);
assert.deepEqual(externalImportsPrompt(screen)?.labels, ["No, disable external imports", "Yes, allow external imports"]);
// 高亮换位: 同一形状仍认, selected 跟着走 (按键策略由 spawn-tmux 分支)。
assert.equal(externalImportsPrompt(screen.replace("❯ No, disable", "  No, disable").replace("  Yes,", "❯ Yes,"))?.selected, 1);
// 圆点尾行变体。
assert.equal(externalImportsPrompt(screen.replace("Enter to confirm · Esc", "Enter to confirm • Esc"))?.choice, 1);

// 任一形状不符 → undefined (调用方退回「只通知、不按键」)。
for (const bad of [
  screen.replace("Allow external CLAUDE.md file imports?", "Allow imports?"),
  screen.replace("External imports:", "Imports:"),
  screen.replace("    /Users/zyy/develop/Guxi11/aiconfig/rules/chat.md\n", "").replace("    /Users/zyy/develop/Guxi11/aiconfig/rules/code.md\n", ""),
  screen.replace("  Enter to confirm · Esc to cancel", ""),
  screen.replace("Enter to confirm · Esc to cancel", "Enter to confirm · Esc to cancel\n  ❯ 3. Something else"),
  screen.replace("Yes, allow external imports", "Yes, and enable full access"),
  screen.replace("No, disable external imports", "No, continue without these permissions"),
  screen.replace("❯ No, disable", "  No, disable"),
  screen.replace("  Yes,", "❯ Yes,"),
  screen + "\n❯ 1. Yes, proceed once",
]) assert.equal(externalImportsPrompt(bad), undefined, bad);

// 别的启动框 / 粘贴进来的文字都不归这条判据。
assert.equal(externalImportsPrompt(`Accessing workspace:
/private/tmp/authorized-workspace
❯ No, exit
  Yes, I trust this folder
Enter to confirm · Esc to cancel`), undefined);
assert.equal(externalImportsPrompt("Just a normal TUI screen\n> done"), undefined);

console.log("external-imports-prompt: ok");
