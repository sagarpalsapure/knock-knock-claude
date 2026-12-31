// Claude Code sessions as Knock Knock delivery targets. Sessions announce themselves through the
// plugin's hooks (SessionStart, UserPromptSubmit, Stop, SessionEnd). A delivery to a session is
// queued in its inbox and reaches the agent at its next hook: when it finishes its current turn
// (the Stop hook keeps it going with the handoff) or when its person sends the next prompt.
// "New session" opens a Terminal window running `claude` in the chosen folder.
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { AgentBackend, Delivered, DeliveryTarget, LocalAgent } from '../core/agents'
import { appleString } from './host'

/** `approved`: the person confirmed this delivery. Auto-delivered replies and follow-ups are not. */
export type Delivery = { id: string; subject: string; text: string; at: number; approved: boolean }

/** Set while the daemon runs a delivery the person confirmed; anything delivered outside it is automatic. */
export const approvedDelivery = new AsyncLocalStorage<true>()

type Session = {
  sessionId: string
  cwd: string
  title: string
  state: 'working' | 'idle'
  /** SessionEnd fired. Kept only while its inbox holds something, in case the session is resumed. */
  ended?: boolean
  startedAt: number
  updatedAt: number
  inbox: Delivery[]
  /** The person let automatic items wake this session through `knock wait` (`knock wait --auto`). */
  reachable?: boolean
  /** Automatic wakes left before the person types in the session again. */
  autoWakes?: number
}

/** Automatic wakes a session may take in a row, with nobody typing, once its person allowed it. */
export const AUTO_WAKES = Number(process.env.KNOCK_AUTO_WAKES) || 10

const SESSION_TTL_MS = 3 * 24 * 3600 * 1000
/** A session that ran no hook for this long is probably gone (crashed, terminal closed). */
const STALE_MS = 12 * 3600 * 1000
const LAUNCH_FILE_TTL_MS = 24 * 3600 * 1000
const MAX_INBOX = 20

const gitTop = (cwd: string) =>
  new Promise<{ top: string; branch: string } | null>((resolve) => {
    execFile('git', ['-C', cwd, 'rev-parse', '--show-toplevel', '--abbrev-ref', 'HEAD'], { timeout: 4000 }, (err, out) => {
      if (err) return resolve(null)
      const [top, branch] = String(out).trim().split('\n')
      resolve(top ? { top, branch: branch ?? '' } : null)
    })
  })

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export class ClaudeSessions implements AgentBackend {
  private sessions = new Map<string, Session>()
  private path: string
  private launchDir: string
  /** Called when a delivery is queued, so the daemon can notify. */
  onQueued: (s: { title: string }, d: Delivery) => void = () => {}

  constructor(home: string) {
    this.path = join(home, 'sessions.json')
    this.launchDir = join(home, 'launch')
    try {
      for (const s of JSON.parse(readFileSync(this.path, 'utf8')) as Session[]) this.sessions.set(s.sessionId, s)
    } catch {
      // first run
    }
    this.prune()
    this.cleanLaunchFiles()
  }

  private cleanLaunchFiles() {
    try {
      const cut = Date.now() - LAUNCH_FILE_TTL_MS
      for (const f of readdirSync(this.launchDir)) {
        const p = join(this.launchDir, f)
        if (statSync(p).mtimeMs < cut) unlinkSync(p)
      }
    } catch {
      // no launch folder yet
    }
  }

  private save() {
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify([...this.sessions.values()]), { mode: 0o600 })
    renameSync(tmp, this.path)
  }

  private prune() {
    const cut = Date.now() - SESSION_TTL_MS
    for (const [id, s] of this.sessions) if (s.updatedAt < cut && !s.inbox.length) this.sessions.delete(id)
  }

  register(sessionId: string, cwd: string) {
    const now = Date.now()
    const s = this.sessions.get(sessionId)
    if (s) {
      s.cwd = cwd || s.cwd
      s.updatedAt = now
      s.ended = false
    } else {
      this.sessions.set(sessionId, {
        sessionId,
        cwd,
        title: basename(cwd) || 'Claude session',
        state: 'idle',
        startedAt: now,
        updatedAt: now,
        inbox: []
      })
    }
    this.prune()
    this.save()
  }

  /** A hook fired: the session is alive, and is now working (prompt) or idle (stop). */
  touch(sessionId: string, cwd: string, state: 'working' | 'idle', prompt?: string) {
    if (!this.sessions.has(sessionId)) this.register(sessionId, cwd)
    const s = this.sessions.get(sessionId)!
    s.state = state
    s.updatedAt = Date.now()
    s.ended = false
    // The person typed: they are here, so automatic wakes start counting again.
    if (prompt !== undefined && s.reachable) s.autoWakes = AUTO_WAKES
    if (prompt && s.title === (basename(s.cwd) || 'Claude session')) {
      const line = prompt.replace(/\s+/g, ' ').trim()
      if (line) s.title = `${basename(s.cwd)}: ${line.length > 60 ? `${line.slice(0, 59)}…` : line}`
    }
    this.save()
  }

  end(sessionId: string) {
    const s = this.sessions.get(sessionId)
    if (!s) return
    s.reachable = false
    s.autoWakes = 0
    if (s.inbox.length) {
      // Keep what wasn't picked up: a resumed session (same id) still gets it. Nothing new is
      // delivered to an ended session, and `knock sessions` shows what is waiting.
      s.state = 'idle'
      s.ended = true
      s.updatedAt = Date.now()
    } else this.sessions.delete(sessionId)
    this.save()
  }

  /** What's waiting for this session, removed once handed over. `approvedOnly` leaves automatic deliveries queued. */
  pull(sessionId: string, approvedOnly = false): Delivery[] {
    const s = this.sessions.get(sessionId)
    if (!s?.inbox.length) return []
    const out = approvedOnly ? s.inbox.filter((d) => d.approved) : s.inbox
    if (!out.length) return []
    s.inbox = approvedOnly ? s.inbox.filter((d) => !d.approved) : []
    this.save()
    return out
  }

  isReachable(sessionId: string) {
    return !!this.sessions.get(sessionId)?.reachable
  }

  setReachable(sessionId: string, wakes: number) {
    if (!this.sessions.has(sessionId)) this.register(sessionId, '')
    const s = this.sessions.get(sessionId)!
    s.reachable = true
    s.autoWakes = wakes
    this.save()
  }

  /**
   * For `knock wait`: handoffs the person approved always wake the session. Automatic replies
   * and follow-ups only do when the person allowed it, and only AUTO_WAKES times in a row
   * without them typing; otherwise they wait for the next prompt, as with the Stop hook.
   */
  pullForWait(sessionId: string): { items: Delivery[]; ended: boolean; wakesLeft: number | null } {
    const s = this.sessions.get(sessionId)
    if (!s) return { items: [], ended: true, wakesLeft: null }
    const autoOk = !!s.reachable && (s.autoWakes ?? 0) > 0
    const items = this.pull(sessionId, !autoOk)
    if (autoOk && items.some((d) => !d.approved)) {
      s.autoWakes = (s.autoWakes ?? 0) - 1
      this.save()
    }
    return { items, ended: !!s.ended, wakesLeft: s.reachable ? s.autoWakes ?? 0 : null }
  }

  /** Can receive a delivery now: not ended, and ran a hook recently (or is mid-turn). */
  private live(s: Session) {
    return !s.ended && (s.state === 'working' || Date.now() - s.updatedAt < STALE_MS)
  }

  list() {
    return [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  // ---- AgentBackend ------------------------------------------------------------------------------

  async listLocalAgents(): Promise<LocalAgent[]> {
    this.prune()
    return Promise.all(
      this.list().filter((s) => this.live(s)).map(async (s) => {
        const git = await gitTop(s.cwd)
        return {
          sessionId: s.sessionId,
          kind: 'chat' as const,
          agent: 'claude',
          state: s.state,
          title: s.title,
          workspace: s.cwd,
          repo: git ? basename(git.top) : '',
          worktreeId: git?.top ?? s.cwd,
          updatedAt: s.updatedAt
        }
      })
    )
  }

  async listWorktrees() {
    const seen = new Map<string, { path: string; name: string; branch: string }>()
    for (const s of this.list()) {
      const git = await gitTop(s.cwd)
      const path = git?.top ?? s.cwd
      if (path && !seen.has(path)) seen.set(path, { path, name: basename(path), branch: git?.branch ?? '' })
    }
    return [...seen.values()]
  }

  async deliverToAgent(target: DeliveryTarget, text: string, subject: string): Promise<Delivered> {
    if (target.type === 'new') return this.launch(target.worktreeId, text)
    const id = target.type === 'session' ? target.sessionId : target.handle
    const s = this.sessions.get(id)
    if (!s || !this.live(s)) throw new Error('That Claude session is no longer open. Pick another one, or start a new session.')
    const d = { id: randomUUID(), subject, text, at: Date.now(), approved: approvedDelivery.getStore() === true }
    s.inbox.push(d)
    if (s.inbox.length > MAX_INBOX) s.inbox.splice(0, s.inbox.length - MAX_INBOX)
    this.save()
    this.onQueued(s, d)
    return { sessionId: s.sessionId, handle: null, title: s.title }
  }

  private launch(dir: string, text: string): Promise<Delivered> {
    mkdirSync(this.launchDir, { recursive: true, mode: 0o700 })
    const file = join(this.launchDir, `${Date.now()}-${randomUUID().slice(0, 8)}.md`)
    writeFileSync(file, text, { mode: 0o600 })
    const custom = process.env.KNOCK_LAUNCH_CMD
    const cmd = `cd ${shellQuote(dir)} || exit 1; claude "$(cat ${shellQuote(file)})"`
    return new Promise((resolve, reject) => {
      const done = (err: Error | null) =>
        err ? reject(new Error(`Could not start a Claude session: ${err.message.split('\n')[0]}`)) : resolve({ sessionId: null, handle: null, title: `New session in ${basename(dir)}` })
      if (custom) return execFile('/bin/sh', ['-c', custom, 'knock-launch', dir, file], { timeout: 15000 }, done)
      if (process.platform !== 'darwin') return reject(new Error('Starting a new session only works on macOS for now. Deliver to a running Claude session instead.'))
      const script = `tell application "Terminal"\nactivate\ndo script ${appleString(cmd)}\nend tell`
      execFile('osascript', ['-e', script], { timeout: 15000 }, done)
    })
  }
}
