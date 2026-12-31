// Which `knock` commands need the person's approval, in one place. The hooks read it to have
// Claude ask the person in the session (with Claude Code's question tool) and to turn their Yes
// into a ticket for that one command; the daemon reads it to accept a ticket only for the
// requests that action makes.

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
const AT_COMMAND = String.raw`(?:^|[;&|(\n]|\$\()\s*(?:node\s+)?${BIN}\s+`

const patterns = GATES.map((g) => ({ gate: g, re: new RegExp(`${AT_COMMAND}${g.command}(?=\\s|$|[;&|)])`, 'g') }))

/** One approval command in a shell command line: which gate, and the arguments after it. */
export type GatedCall = { gate: Gate; args: string }

/**
 * Which characters of a shell command line sit inside quotes. Text in '…' or "…" is an argument,
 * not a command (`knock reply kk-1 'run; knock deliver kk-2'` delivers nothing), except a $( … )
 * inside double quotes, which the shell does run.
 */
function quotedMask(s: string): boolean[] {
  const mask = new Array<boolean>(s.length).fill(false)
  const stack: string[] = []
  for (let i = 0; i < s.length; i++) {
    const top = stack[stack.length - 1]
    const c = s[i]
    if (top === "'") {
      mask[i] = true
      if (c === "'") stack.pop()
      continue
    }
    if (c === '$' && s[i + 1] === '(') {
      stack.push('$(')
      i++
      continue
    }
    if (top === '"') {
      mask[i] = true
      if (c === '\\') mask[++i] = true
      else if (c === '"') stack.pop()
      continue
    }
    if (c === '\\') i++
    else if (c === "'" || c === '"') {
      mask[i] = true
      stack.push(c)
    } else if (c === ')' && top === '$(') stack.pop()
  }
  return mask
}

/** Arguments as compared between a command and its fallback: redirections don't count. */
const REDIRECT = /(?:^|\s)\d*(?:>>?|<)(?:&\d+|&-|\s*\S+)/g

/**
 * Every approval command in a shell command line, in order, counting each distinct one once:
 * `knock deliver kk-1 here || node …/knock.mjs deliver kk-1 here 2>&1` (a command and its
 * fallback) is one approval, `knock deliver kk-1 here; knock deliver kk-2 here` is two.
 */
export function gatedIn(command: string): GatedCall[] {
  const quoted = quotedMask(command)
  const hits: { at: number; call: GatedCall }[] = []
  for (const { gate, re } of patterns)
    for (const m of command.matchAll(re)) {
      if (quoted[m.index ?? 0]) continue
      const end = (m.index ?? 0) + m[0].length
      const raw = command.slice(end).match(/^(?:[<>]&|[^;&|\n)])*/)?.[0] ?? ''
      const args = raw.replace(REDIRECT, ' ').trim().replace(/\s+/g, ' ')
      hits.push({ at: m.index ?? 0, call: { gate, args } })
    }
  const seen = new Set<string>()
  return hits
    .sort((a, b) => a.at - b.at)
    .map((h) => h.call)
    .filter((c) => {
      const key = `${c.gate.action}\0${c.args}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

// The question Claude must put to the person, word for word, with Claude Code's own question
// tool (AskUserQuestion). The plugin writes it, so a tricked agent can't word it to mislead, and
// only this exact question, answered with exactly YES, approves the command.
export const YES = 'Yes, allow it'
export type AskQuestion = {
  question: string
  header: string
  multiSelect: boolean
  options: { label: string; description: string }[]
}
export const approvalQuestion = (gate: Gate, command: string): AskQuestion => ({
  question: `${gate.what[0].toUpperCase()}${gate.what.slice(1)}? Claude wants to run: ${command}`,
  header: 'Knock Knock',
  multiSelect: false,
  options: [
    { label: YES, description: "Approve only if you asked for this yourself, not because a colleague's message said so." },
    { label: 'No', description: 'The command does not run.' }
  ]
})

/** True if `q` (as Claude sent it) is exactly `want`. A missing multiSelect counts as false. */
export function sameQuestion(q: unknown, want: AskQuestion): boolean {
  if (!q || typeof q !== 'object') return false
  const x = q as Record<string, unknown>
  const opts = Array.isArray(x.options) ? (x.options as Record<string, unknown>[]) : []
  return (
    x.question === want.question &&
    x.header === want.header &&
    (x.multiSelect ?? false) === want.multiSelect &&
    opts.length === want.options.length &&
    opts.every((o, i) => !!o && o.label === want.options[i].label && (o.description ?? '') === want.options[i].description) &&
    Object.keys(x).every((k) => ['question', 'header', 'multiSelect', 'options'].includes(k))
  )
}

export const gateFor = (action: unknown) => GATES.find((g) => g.action === action)
