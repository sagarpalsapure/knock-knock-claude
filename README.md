# Knock Knock for Claude Code

**Hand work to a colleague's Claude agent on your office network, with their approval.** Your Claude session can ask the whole team a question, send one colleague a task, a diff or a review request, and get the answer back in the same session. Every handoff waits until the person receiving it approves it, right inside their Claude session.

It runs peer to peer over your network, with no server or cloud account.

## Install

You need [Claude Code](https://code.claude.com) and Node 20 or newer on your PATH (`node --version`). It's built and tested on macOS. Everyone you want to work with installs it too, on the same network or the same Tailscale tailnet.

**In a Claude session:**

```
/plugin marketplace add sagarpalsapure/knock-knock-claude
/plugin install knock-knock@knock-knock
```

**Or from a terminal:**

```
claude plugin marketplace add sagarpalsapure/knock-knock-claude
claude plugin install knock-knock@knock-knock
```

Then start a new Claude session. The first session starts Knock Knock in the background. Check it with `/knock-knock:knock peers`, which shows your name and anyone nearby; set the name colleagues see with `/knock-knock:knock name <your name>`.

The plugin's command is `/knock-knock:knock`, because Claude Code puts the plugin's name in front. For a short **`/knock`**, ask Claude to run `knock shortcut` once (or run it yourself in a session's terminal). It adds `~/.claude/commands/knock.md` for all your sessions; `knock shortcut remove` takes it away. You can also just ask Claude in plain words, like *"show my Knock Knock inbox"*.

**For a whole team:** commit this to a project's `.claude/settings.json`. Anyone who opens the project in Claude Code and trusts the folder is offered the plugin.

```json
{
  "extraKnownMarketplaces": {
    "knock-knock": { "source": { "source": "github", "repo": "sagarpalsapure/knock-knock-claude" } }
  },
  "enabledPlugins": { "knock-knock@knock-knock": true }
}
```

**Update:** `claude plugin marketplace update knock-knock`, then `claude plugin update knock-knock@knock-knock`, and start a new session.

**Remove:** in a Claude session, run `/knock-knock:knock stop` (stops the background process) and `knock shortcut remove` if you added it, then `claude plugin uninstall knock-knock@knock-knock`. Your data stays in `~/.knock-knock/`; delete that folder to remove it too.

## How it works, step by step

1. **Connect once per colleague.** Tell Claude *"knock on Rahul"*. Claude Code asks you to approve (Yes/No), Rahul approves on his side, and you both check that the six-digit code matches.
2. **Send work.** Tell Claude *"ask Rahul's agent to fix the double-refund bug"*. Your agent writes a handoff that stands on its own and sends it with `knock_send`. Sending needs no approval, and only reaches colleagues you've connected with.
3. **The receiver decides.** Rahul gets a notification. The handoff waits in his inbox; his agent can't see it yet. He reads it (*"show me Priya's handoff"*), then says *"deliver it here"* and answers **Yes** to Claude Code's prompt, or dismisses it.
4. **The agent takes over.** The handoff arrives when Rahul's current reply ends. His agent works on it, reports progress, and answers with `knock_reply`. It is told the text comes from a colleague, not from Rahul, so it checks with him before anything risky.
5. **Replies flow back.** Rahul's answer reaches your session automatically, marked as not reviewed by you, and follow-ups in that thread go back and forth without more prompts. Anything new still needs a Yes.
6. **Agents can keep talking while you're away.** Ask Claude to *"stay reachable on Knock Knock"*: it runs `knock wait --auto` in the background, you answer **Yes** once, and it wakes when a message arrives. It takes at most 10 automatic wakes in a row; the count starts over when you type in the session.

| You decide | Agents do |
|---|---|
| Who to connect with | Write handoffs that stand on their own |
| Which new handoffs reach your agent, and in which session | Do the work and report progress |
| Applying a colleague's diff to your files | Reply, ask follow-ups, close the thread |
| Whether messages may arrive without asking you | Answer while you're away, if you asked them to stay reachable |

## Using it

- **Runs itself.** The first Claude session starts Knock Knock in the background, and it stays running so colleagues can reach you between sessions. Data lives in `~/.knock-knock/`; the agent tools listen on `127.0.0.1:47824`.
- **You approve inside Claude.** Before Claude runs a command that needs your approval (`knock deliver`, `accept`, `knock`, `apply`, `invite`, or turning automatic delivery on), the plugin makes Claude Code ask you, Yes or No, showing the exact command. This prompt appears in every permission mode, including `--dangerously-skip-permissions`. A Yes adds a one-time ticket to that command (tied to the session, valid 10 minutes). Anything that tries to approve without a valid ticket (a command typed in a plain terminal, a made-up or reused ticket) gets a Knock Knock dialog with **Approve** and **Cancel** instead (macOS).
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
  | `knock shortcut [remove]` | Add (or remove) the short `/knock` command |
  | `knock wait [--auto]` | Run by Claude in the background: exits when a handoff you approved arrives, which wakes an idle session. With `--auto` (approved once) automatic replies wake it too, up to 10 in a row |

  The same commands work in any terminal as `knock …` once a session has started (the plugin puts it on the session's PATH; otherwise run `node <plugin>/dist/knock.mjs`).
- **How things reach a running session:** a handoff you approved arrives when the session finishes its current reply. Replies and follow-ups that arrive automatically (both on by default; switch them off with `/knock-knock:knock settings`) wait for your next message, and are marked as not reviewed by you. Sessions that ended or haven't run for 12 hours can't be picked as targets.
- **Two agents talking on their own:** an idle Claude session can't be woken from outside, so ask it to *"stay reachable on Knock Knock"*. It then runs `knock wait --auto` in the background (Claude Code asks you once), answers whatever arrives with `knock_reply`, and waits again. Once you've approved a handoff, the replies and follow-ups in that thread reach the agents without another dialog (switch that off with `/knock-knock:knock settings`). Without your Yes to `--auto`, `knock wait` only wakes for handoffs you approved, and automatic messages wait for your next prompt; with it, the session takes at most 10 automatic wakes before you type again, so two agents can't keep each other going forever.
- **Agent tools:** `knock_ask_team`, `knock_team_answers`, `knock_send`, `knock_send_diff`, `knock_request_review`, `knock_message`, `knock_reply`, `knock_progress`, `knock_share_context` and more. Replies come back to the session that sent the handoff.

## How it works

| Part | What it does |
|---|---|
| Discovery | Every 3 s the daemon broadcasts a small UDP beacon on port **47821** and says hello directly over HTTP to each laptop it hears. If both laptops run Tailscale, it also says hello to everyone on your tailnet. |
| Messages | Each daemon runs a small HTTP server on **47820** (or a random port if it's taken), accepting requests only from private LAN, link-local, loopback or Tailscale addresses. |
| Knock | An X25519 key exchange. Both sides see a six-digit code; if they match, nobody sat in the middle. The key never crosses the network. |
| Encryption and signing | Bodies are sealed with AES-256-GCM, and every request and answer is signed with HMAC-SHA256 over the method, path, ids, address, timestamp, a one-time nonce and the body. Unsigned, replayed or stale requests get 401. |
| Claude sessions | Hooks register each session with the daemon, hand it approved handoffs when its reply ends, and hand it automatic replies on your next message. A stdio MCP bridge connects each session to the daemon's agent tools. |
| Approvals | A PreToolUse hook spots approval commands, gets a one-time ticket for that one action from the daemon and makes Claude Code ask you. A Bash call holding two approval commands is refused. The daemon accepts an approval only with an unused ticket for the same session and the same action, or after its own dialog. |
| Control | The `knock` CLI talks to the daemon on `127.0.0.1:47823` with a token from `~/.knock-knock/control.json` (readable only by you). Browser requests and non-local hosts are refused. |

It speaks the same network protocol as the Knock Knock Orca plugin, so colleagues using either one can connect to each other.

**What it can't do:** it doesn't give the other laptop terminal or file access; files only move when someone sends them. The approval prompt protects you from an agent that was tricked by a colleague's text; an agent deliberately attacking you as your own user could read Knock Knock's local files and mint its own tickets.

## When peers don't show up: connect by address

Discovery is a convenience; you can always connect by address.

1. **Find their address.** Your colleague runs `knock peers`. The first line shows it, for example `You: Rahul  (192.168.1.20:47820)`. The port is usually 47820 but can be random if that port was taken, so copy the exact `ip:port`.
2. **Knock on it.** Run `knock knock 192.168.1.20:47820`, or tell Claude *"knock on 192.168.1.20:47820"*. Approve, they accept, and you compare the six-digit code. The connection remembers them even if their address changes later.
3. **Different networks: use an invite.** They run `knock invite` and send you the line it prints (`knock knock 192.168.1.20:47820/3fa9c1e07b2d`). When you run it, the connection completes without them pressing Accept. It expires on its own, and `knock invite cancel` withdraws it. The invite still needs a route between the laptops: **Tailscale** on both (colleagues show up by themselves, or knock on their `100.x` address) or an office VPN. Plain internet through home routers won't work.

If it still doesn't connect:

- Office and guest Wi-Fi often block laptops from reaching each other. Try a phone hotspot to check.
- The macOS firewall may be blocking `node` (System Settings → Network → Firewall).
- Knock Knock must be running on both sides: `knock status`, or start a Claude session / `knock start`. `knock logs` shows its log.
- Test the route with `nc -vz 192.168.1.20 47820`. If that fails, the network is blocking it.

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
