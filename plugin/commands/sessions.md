---
description: Your Claude sessions that can receive Knock Knock handoffs
allowed-tools: Bash(knock sessions)
---

Run `knock sessions` with the Bash tool and show the output as is, briefly.

- If `knock` is not on PATH, run `node "${CLAUDE_PLUGIN_ROOT}/dist/knock.mjs" sessions` instead.
- If it says Knock Knock is not running, run `knock start` first, then retry.
