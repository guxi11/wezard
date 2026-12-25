---
description: 统计当前会话（含子会话）的 token 用量与成本，不跨 /clear
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/cli/corps.sh:*)
argument-hint: [tag]
---

!`${CLAUDE_PLUGIN_ROOT}/cli/corps.sh audit $ARGUMENTS`
