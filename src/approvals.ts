// Which `knock` commands need the person's approval, in one place. The PreToolUse hook reads it
// to ask the person in the Claude session and to mint a ticket for that one action; the daemon
// reads it to accept a ticket only for the requests that action makes.

export type Gate = {
  /** What the ticket is minted for. */
  action: string
  /** The `knock` subcommand (and arguments) that needs approval, as a regex source. */
  command: string
  /** The daemon requests a ticket for this action may approve. */
  requests: string[]
  /** How the in-session prompt describes it. */
  what: string
}

export const GATES: Gate[] = [
  { action: 'deliver', command: 'deliver', requests: ['handoff.deliver'], what: "let a colleague's handoff reach your agent" },
  { action: 'accept', command: 'accept', requests: ['link.accept'], what: 'connect with a colleague' },
  { action: 'knock', command: '(?:knock|connect)', requests: ['peer.connect', 'peer.connectAddress'], what: 'knock on a colleague' },
  { action: 'apply', command: 'apply', requests: ['handoff.applyDiff'], what: "apply a colleague's diff to your files" },
  { action: 'invite', command: 'invite(?!\\s+cancel\\b)', requests: ['invite.create'], what: 'create an invite code anyone can use to connect to you' },
  {
    action: 'settings',
    command: 'settings\\s+(?:autoDeliverReplies|autoDeliverFollowups)\\s+on',
    requests: ['settings.set'],
    what: "let colleagues' messages reach your agent without asking you"
  },
  {
    action: 'stay-reachable',
    command: 'wait(?:\\s+[^\\s;&|]+)*?\\s+--auto',
    requests: ['session.stayReachable'],
    what: "let colleagues' automatic replies wake this session while you're away"
  }
]

// `knock` (or `knock.mjs`, possibly via `node`, possibly with a quoted path) at command position:
// the start of the line or after a shell separator, never inside an argument like `echo knock …`.
const BIN = String.raw`(?:"[^"\n]*\/knock(?:\.mjs)?"|'[^'\n]*\/knock(?:\.mjs)?'|(?:[^\s"';&|]*\/)?knock(?:\.mjs)?)`
const AT_COMMAND = String.raw`(?:^|[;&|(\x60\n]|\$\()\s*(?:node\s+)?${BIN}\s+`

const patterns = GATES.map((g) => ({ gate: g, re: new RegExp(`${AT_COMMAND}${g.command}(?=\\s|$|[;&|)\\x60])`, 'g') }))

/** Every approval command in a shell command line, in order. */
export function gatedIn(command: string): Gate[] {
  const hits: { at: number; gate: Gate }[] = []
  for (const { gate, re } of patterns) for (const m of command.matchAll(re)) hits.push({ at: m.index ?? 0, gate })
  return hits.sort((a, b) => a.at - b.at).map((h) => h.gate)
}

export const gateFor = (action: unknown) => GATES.find((g) => g.action === action)
