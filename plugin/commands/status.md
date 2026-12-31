---
description: Is Knock Knock running, and what it is doing
allowed-tools: Bash(knock status)
---

Run `knock status` with the Bash tool and show the output as is, briefly.

- If `knock` is not on PATH, run `node "${CLAUDE_PLUGIN_ROOT}/dist/knock.mjs" status` instead.
- If it says Knock Knock is not running, run `knock start` first, then retry.
