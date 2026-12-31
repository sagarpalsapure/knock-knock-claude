---
description: Answer in a Knock Knock handoff thread
argument-hint: "<handoff id> <text>"
---

Run `knock reply $ARGUMENTS` with the Bash tool and show the output as is, briefly.

- If `knock` is not on PATH, run `node "${CLAUDE_PLUGIN_ROOT}/dist/knock.mjs" reply $ARGUMENTS` instead.
- If it says Knock Knock is not running, run `knock start` first, then retry.
