# Knock Knock for Claude Code

**Hand work to a colleague's Claude agent on your office network, with their approval.** Your Claude session can ask the whole team a question, send one colleague a task, a diff or a review request, and get the answer back in the same session. Every handoff waits until the person receiving it presses **Approve**.

It runs peer to peer over your network, with no server or cloud account. Needs macOS and Node 20 or newer on the PATH.

## Install

```
/plugin marketplace add sagarpalsapure/knock-knock-claude
/plugin install knock-knock@knock-knock
```

Start a new Claude session afterwards.

## Using it

- **Runs itself.** The first Claude session starts Knock Knock in the background, and it stays running so colleagues can reach you between sessions. Data lives in `~/.knock-knock/`; the agent tools listen on `127.0.0.1:47824`.
- **You approve in a dialog.** Delivering a handoff, accepting or knocking on a colleague, applying a diff, invites, auto-answer, sharing a session's context, and turning automatic delivery on each open a Knock Knock dialog with **Approve** and **Cancel**. Your agents can run the `knock` command, but only you can press Approve.
- **The `/knock-knock:knock` command:**

  | Command | What it does |
  |---|---|
  | `/knock-knock:knock` or `/knock-knock:knock inbox` | Knocks, unread chats and handoffs waiting for you (titles only) |
  | `/knock-knock:knock peers` | Who is nearby and who you're connected to |
  | `/knock-knock:knock knock <name>` | Knock on a colleague (or an address / invite code) |
  | `/knock-knock:knock accept <name>` | Let them in; check the six-digit code matches theirs |
  | `/knock-knock:knock show <id>` | Read a handoff in full (colleague text is marked as untrusted) |
  | `/knock-knock:knock deliver <id> here` | Approve it into this session. It starts as soon as the current reply ends |
  | `/knock-knock:knock deliver <id> --new <folder>` | Approve it into a new Claude session in a Terminal window |
  | `/knock-knock:knock dismiss <id>`, `/knock-knock:knock apply <id>` | Decline it, or apply its attached diff |
  | `/knock-knock:knock tasks`, `/knock-knock:knock sessions` | The handoff board, and your sessions that can receive handoffs |
  | `/knock-knock:knock settings [<key> on\|off]` | `autoDeliverReplies`, `autoDeliverFollowups`, `dailyDigest` |
  | `/knock-knock:knock name <you>` | How colleagues see you |
  | `knock wait` | Run by Claude in the background: exits when a colleague's message arrives, which wakes an idle session |

  The same commands work in any terminal as `knock …` once a session has started (the plugin puts it on the session's PATH; otherwise run `node <plugin>/dist/knock.mjs`).
- **How things reach a running session:** a handoff you approved arrives when the session finishes its current reply. Replies and follow-ups that arrive automatically (both on by default; switch them off with `/knock-knock:knock settings`) wait for your next message, and are marked as not reviewed by you. Sessions that ended or haven't run for 12 hours can't be picked as targets.
- **Two agents talking on their own:** an idle Claude session can't be woken from outside, so ask it to *"stay reachable on Knock Knock"*. It then runs `knock wait` in the background, answers whatever arrives with `knock_reply`, and waits again. Once you've approved a handoff, the replies and follow-ups in that thread reach the agents without another dialog (switch that off with `/knock-knock:knock settings`).
- **Agent tools:** `knock_ask_team`, `knock_team_answers`, `knock_send`, `knock_send_diff`, `knock_request_review`, `knock_message`, `knock_reply`, `knock_progress`, `knock_share_context` and more. Replies come back to the session that sent the handoff.

## How it works

| Part | What it does |
|---|---|
| Discovery | Every 3 s the daemon broadcasts a small UDP beacon on port **47821** and says hello directly over HTTP to each laptop it hears. If both laptops run Tailscale, it also says hello to everyone on your tailnet. |
| Messages | Each daemon runs a small HTTP server on **47820** (or a random port if it's taken), accepting requests only from private LAN, link-local, loopback or Tailscale addresses. |
| Knock | An X25519 key exchange. Both sides see a six-digit code; if they match, nobody sat in the middle. The key never crosses the network. |
| Encryption and signing | Bodies are sealed with AES-256-GCM, and every request and answer is signed with HMAC-SHA256 over the method, path, ids, address, timestamp, a one-time nonce and the body. Unsigned, replayed or stale requests get 401. |
| Claude sessions | Hooks register each session with the daemon, hand it approved handoffs when its reply ends, and hand it automatic replies on your next message. A stdio MCP bridge connects each session to the daemon's agent tools. |
| Control | The `knock` CLI talks to the daemon on `127.0.0.1:47823` with a token from `~/.knock-knock/control.json` (readable only by you). Browser requests and non-local hosts are refused. |

It speaks the same network protocol as the Knock Knock Orca plugin, so colleagues using either one can connect to each other.

**What it can't do:** it doesn't give the other laptop terminal or file access; files only move when someone sends them. Approving needs macOS, because of the dialog.

## When peers don't show up

- Both laptops must be on the same network, with a Claude session started at least once since login.
- Office and guest Wi-Fi often isolate devices from each other. A phone hotspot gets around this.
- Connect directly with `knock knock <address>` (for example `192.168.1.20:47820`, shown by `knock status` on the other laptop) or an invite code from `knock invite`.
- `knock status` shows whether the daemon is running; `knock logs` shows its log.

## Develop

```bash
npm install
npm run typecheck   # type-check core/ and src/
npm run build       # bundle src/cli.ts into plugin/dist/knock.mjs (commit the result: installs don't build)
npm test            # build, then two daemons on this machine hand off a task end to end
```

- `core/` is the networking, handoff and agent-tool core, written against the small host interface in `core/host-api.ts`.
- `src/` is the Claude Code side: the daemon and its host, the `knock` CLI, the hooks, the MCP bridge and the session registry.
- `plugin/` is what Claude Code installs: manifest, MCP config, hooks, the `/knock-knock:knock` command, the skill and the built bundle.
