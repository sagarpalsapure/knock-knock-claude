// The Knock Knock background process for Claude Code: the unchanged worker on a stand-in host,
// plus a control endpoint on 127.0.0.1 for the `knock` CLI and the plugin's hooks. Only callers
// holding the token in KNOCK_HOME/control.json (mode 0600) get in.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import activate from '../core/worker'
import { useAgentBackend } from '../core/agents'
import { approvalQuestion as approvalQuestionFor, type AskQuestion, gateFor, sameQuestion, YES } from './approvals'
import { AUTO_WAKES, approvedDelivery, ClaudeSessions } from './claude-agents'
import { confirmWithPerson, createHost, knockHome, notifyDesktop } from './host'
import { CONTROL_PORT, mcpPort as standaloneMcpPort, probeMcp, VERSION } from './client'

/** This plugin's settings and their defaults. */
const SETTINGS = [
  { key: 'displayName', default: '' },
  { key: 'autoDeliverReplies', default: true },
  { key: 'autoDeliverFollowups', default: true },
  { key: 'dailyDigest', default: true },
  { key: 'retentionDays', default: 0 }
]

type Thread = { id: string; title: string; peerName: string }
type Peer = { id?: string; peerId?: string; name: string; code?: string | null }

function readBody(req: IncomingMessage, limit = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) {
        reject(new Error('too_large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export async function runDaemon(): Promise<void> {
  const home = knockHome()
  const mcpPort = standaloneMcpPort()
  const controlPort = Number(process.env.KNOCK_CONTROL_PORT || CONTROL_PORT)

  if (await probeMcp(mcpPort)) {
    process.stderr.write(`Knock Knock is already running (port ${mcpPort}). Nothing to start.\n`)
    process.exit(0)
  }

  // The worker serves its agent tools on KNOCK_MCP_PORT.
  process.env.KNOCK_MCP_PORT = String(mcpPort)
  const sessions = new ClaudeSessions(home)
  sessions.onQueued = (s, d) => notifyDesktop('Knock Knock', `Delivered to "${s.title}": it picks it up after its current turn or your next prompt (${d.subject.slice(0, 60)})`)
  useAgentBackend(sessions)

  const host = createHost(home, SETTINGS)
  const token = randomBytes(24).toString('hex')
  const want = Buffer.from(token)

  // ---- approvals: the person confirms in a dialog, never just a CLI call an agent could make ----
  const threadTitle = async (threadId: unknown) => {
    const { threads } = (await host.request('handoffs.get', undefined)) as { threads: Thread[] }
    const t = threads.find((x) => x.id === threadId)
    if (!t) throw new Error('Unknown handoff.')
    return `"${t.title}" from ${t.peerName}`
  }
  const peerName = async (peerId: unknown) => {
    const s = (await host.request('state.get', undefined)) as { peers: Peer[]; links: Peer[] }
    const p = [...s.links.map((l) => ({ ...l, id: l.peerId })), ...s.peers].find((x) => x.id === peerId)
    return { name: p?.name ?? 'this colleague', code: s.links.find((l) => l.peerId === peerId)?.code ?? null }
  }
  const sessionTitle = async (sessionId: unknown) => sessions.list().find((x) => x.sessionId === sessionId)?.title ?? 'a Claude session'
  /** The question to ask before running a request, or null when it needs no approval. */
  const approvalQuestion = async (name: string, input: Record<string, unknown>): Promise<string | null> => {
    switch (name) {
      case 'handoff.deliver': {
        const target = input.target as { type: string; sessionId?: string; worktreeId?: string }
        const where = target?.type === 'new' ? `a new Claude session in ${target.worktreeId}` : `"${await sessionTitle(target?.sessionId)}"`
        return `Let your agent work on the handoff ${await threadTitle(input.threadId)}?\n\nIt goes to ${where}.`
      }
      case 'handoff.applyDiff':
        return `Apply the diff from ${await threadTitle(input.threadId)} to ${String(input.path)}?`
      case 'link.accept': {
        const p = await peerName(input.peerId)
        return `Connect with ${p.name}?${p.code ? `\n\nCheck code ${p.code}: it must match what they see.` : ''}`
      }
      case 'peer.connect':
        return `Knock on ${(await peerName(input.peerId)).name}?`
      case 'peer.connectAddress':
        return `Connect to the Knock Knock at ${String(input.address)}?`
      case 'invite.create':
        return 'Create an invite code? Whoever uses it connects to you without you pressing Accept.'
      case 'handoff.prefs':
        if (input.allow === true) return `Accept handoffs from ${(await peerName(input.peerId)).name} again?`
        if (input.autoAnswer && typeof input.autoAnswer === 'object')
          return `Let ${(await peerName(input.peerId)).name}'s agent ask questions straight to "${await sessionTitle((input.autoAnswer as { sessionId?: string }).sessionId)}" without asking you each time?`
        return null
      case 'handoff.shareContext':
        return `Have "${await sessionTitle(input.sessionId)}" write a summary of its work and send it to ${(await peerName(input.peerId)).name}?`
      case 'watch.add':
        return `When "${await sessionTitle(input.sessionId)}" finishes, send its summary to ${(await peerName(input.peerId)).name}?`
      default:
        return null
    }
  }
  // Approving inside a Claude session, in three steps, all through the plugin's hooks:
  //   1. Claude runs a `knock` command that needs approval. The Bash hook stops it and hands
  //      Claude the exact question to ask (approval.check → a pending ask).
  //   2. Claude asks it with Claude Code's question tool. The hook before that tool checks the
  //      question is word for word ours and carries no pre-filled answer (approval.asked); the
  //      hook after it reads the person's own answer (approval.answered → a grant).
  //   3. Claude runs the same command again. The Bash hook trades the grant for a ticket
  //      (approval.check), which the CLI hands back with its request.
  // A ticket is for one action (src/approvals.ts) in one session, used once; a request that
  // carries a valid ticket for it skips the dialog, and anything else still gets the dialog.
  const TICKET_MS = Number(process.env.KNOCK_TICKET_MS) || 10 * 60_000
  const tickets = new Map<string, { sessionId: string; action: string; at: number }>()
  type Pending = { action: string; command: string; question: AskQuestion; toolUseId?: string; at: number }
  const asks = new Map<string, Pending>() // by session: the one question waiting to be asked/answered
  const grants = new Map<string, { action: string; command: string; at: number }>() // by session
  const fresh = (at: number) => Date.now() - at < TICKET_MS
  const useTicket = (p: Record<string, unknown>, request: string): boolean => {
    const id = typeof p.ticket === 'string' ? p.ticket : ''
    const t = id ? tickets.get(id) : undefined
    if (!t) return false
    tickets.delete(id)
    return Date.now() - t.at < TICKET_MS && t.sessionId === String(p.sessionId ?? '') && !!gateFor(t.action)?.requests.includes(request)
  }
  const approve = async (question: string | null, p: Record<string, unknown>, request: string) => {
    if (!question || useTicket(p, request)) return
    if (!(await confirmWithPerson(question))) throw new Error('Not approved: the person did not approve it.')
  }
  const AUTO_SETTINGS = new Set(['autoDeliverReplies', 'autoDeliverFollowups'])

  const methods: Record<string, (p: Record<string, unknown>) => unknown> = {
    request: async (p) => {
      const name = String(p.name)
      const input = (p.input ?? {}) as Record<string, unknown>
      await approve(await approvalQuestion(name, input), p, name)
      return name === 'handoff.deliver' ? approvedDelivery.run(true, () => host.request(name, input)) : host.request(name, input)
    },
    command: (p) => host.command(String(p.id)),
    status: () => ({ version: VERSION, pid: process.pid, home, status: host.status(), settings: host.getSettings(), mcpPort }),
    'settings.set': async (p) => {
      const key = String(p.key)
      if (AUTO_SETTINGS.has(key) && p.value === true)
        await approve(`Turn on "${key === 'autoDeliverReplies' ? 'deliver replies to my handoffs straight to the session that sent them' : 'deliver follow-ups in approved threads to the same session'}"? Those messages then reach your agent without asking you.`, p, 'settings.set')
      await host.setSetting(key, p.value as never)
      return host.getSettings()
    },
    events: (p) => host.events(Number(p.since ?? 0)),
    // Step 1 and 3: the Bash hook, for a command that needs approval.
    'approval.check': (p) => {
      const sessionId = String(p.sessionId ?? '')
      const command = String(p.command ?? '')
      const gate = gateFor(p.action)
      if (!sessionId || !gate) throw new Error('Unknown approval action.')
      const g = grants.get(sessionId)
      if (g && g.action === gate.action && g.command === command && fresh(g.at)) {
        grants.delete(sessionId)
        // One open ticket per session: an unused older one is dropped.
        const now = Date.now()
        for (const [id, t] of tickets) if (now - t.at >= TICKET_MS || t.sessionId === sessionId) tickets.delete(id)
        const id = randomBytes(16).toString('hex')
        tickets.set(id, { sessionId, action: gate.action, at: now })
        return { ticket: id }
      }
      // Anything else (no Yes yet, or a different command) starts over with a new question.
      grants.delete(sessionId)
      const question = approvalQuestionFor(gate, command)
      asks.set(sessionId, { action: gate.action, command, question, at: Date.now() })
      return { question }
    },
    // Step 2, before the question shows: is it our question, asked exactly as given?
    'approval.asked': (p) => {
      const sessionId = String(p.sessionId ?? '')
      const a = asks.get(sessionId)
      const questions = Array.isArray(p.questions) ? (p.questions as Record<string, unknown>[]) : []
      // Ours, even reworded: our header, or the command it is about.
      const mine = (q: Record<string, unknown>) =>
        !!q && (q.question === a?.question.question || q.header === a?.question.header || (typeof q.question === 'string' && !!a && q.question.includes(a.command)))
      if (!a || !fresh(a.at) || !questions.some(mine)) return { ours: false }
      const exact = questions.length === 1 && sameQuestion(questions[0], a.question) && !p.prefilled && typeof p.toolUseId === 'string'
      if (exact) a.toolUseId = String(p.toolUseId)
      else asks.delete(sessionId)
      return { ours: true, ok: exact }
    },
    // Step 2, after the person answered: only their exact Yes to that very question counts.
    'approval.answered': (p) => {
      const sessionId = String(p.sessionId ?? '')
      const a = asks.get(sessionId)
      if (!a || !a.toolUseId || a.toolUseId !== p.toolUseId) return { ours: false }
      asks.delete(sessionId)
      const answers = (p.answers ?? {}) as Record<string, unknown>
      const yes = fresh(a.at) && answers[a.question.question] === YES
      if (yes) grants.set(sessionId, { action: a.action, command: a.command, at: Date.now() })
      return { ours: true, approved: yes }
    },
    'session.stayReachable': async (p) => {
      const sessionId = String(p.sessionId ?? '')
      if (!sessions.isReachable(sessionId))
        await approve(
          `Let automatic replies and follow-ups from colleagues wake "${await sessionTitle(sessionId)}" while you're away?\n\nUp to ${AUTO_WAKES} in a row; the count starts over each time you type in that session.`,
          p,
          'session.stayReachable'
        )
      sessions.setReachable(sessionId, AUTO_WAKES)
      return { ok: true }
    },
    'session.register': (p) => sessions.register(String(p.sessionId), String(p.cwd ?? '')),
    'session.touch': (p) => sessions.touch(String(p.sessionId), String(p.cwd ?? ''), p.state === 'working' ? 'working' : 'idle', typeof p.prompt === 'string' ? p.prompt : undefined),
    'session.end': (p) => sessions.end(String(p.sessionId)),
    'session.pull': (p) => sessions.pull(String(p.sessionId), p.approvedOnly === true),
    'session.wait': (p) => sessions.pullForWait(String(p.sessionId)),
    'session.list': () => sessions.list().map(({ inbox, ...s }) => ({ ...s, waiting: inbox.length })),
    shutdown: () => {
      setTimeout(() => stop(0), 50)
      return { ok: true }
    }
  }

  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(req.headers.host ?? ''))) return send(403, { error: 'bad_host' })
    if (req.headers.origin) return send(403, { error: 'browser_requests_refused' })
    const got = Buffer.from(String(req.headers['x-knock-token'] ?? ''))
    if (got.length !== want.length || !timingSafeEqual(got, want)) return send(401, { error: 'bad_token' })
    if (req.method !== 'POST' || req.url !== '/rpc') return send(404, { error: 'not_found' })
    try {
      const { method, params } = JSON.parse(await readBody(req)) as { method: string; params?: Record<string, unknown> }
      const fn = methods[method]
      if (!fn) return send(404, { error: `unknown method ${method}` })
      send(200, { result: (await fn(params ?? {})) ?? null })
    } catch (e) {
      send(200, { error: e instanceof Error ? e.message : String(e) })
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(controlPort, '127.0.0.1', () => resolve())
  }).catch((e: Error) => {
    process.stderr.write(`Knock Knock daemon already running (control port ${controlPort}: ${e.message})\n`)
    process.exit(0)
  })

  const controlFile = join(home, 'control.json')
  writeFileSync(controlFile, JSON.stringify({ port: controlPort, token, pid: process.pid, mcpPort }), { mode: 0o600 })

  let stopping = false
  const stop = (code: number) => {
    if (stopping) return
    stopping = true
    host.flush()
    try {
      rmSync(controlFile, { force: true })
    } catch {
      // gone already
    }
    server.close()
    setTimeout(() => process.exit(code), 300)
  }
  // A stray failure must not take the process down and leave a stale control.json behind.
  process.on('unhandledRejection', (e) => console.error(`unhandled rejection: ${e instanceof Error ? e.stack : String(e)}`))
  process.on('uncaughtException', (e) => console.error(`uncaught exception: ${e.stack ?? e.message}`))
  process.on('SIGINT', () => stop(0))
  process.on('SIGTERM', () => stop(0))
  process.on('exit', () => host.flush())

  activate(host.api)
}
