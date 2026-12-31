// v0.6 helpers that run on this laptop only: reminders on messages, "send when my agent finishes",
// and notification preferences (what to be told about, and quiet hours).
import { randomUUID } from 'node:crypto'
import { listLocalAgents, type LocalAgent } from './agents'
import { plain, type PeerCtx } from './ctx'

const TICK_MS = 20000
const MAX_REMINDERS = 100
const MAX_WATCHES = 20
const MAX_TEXT = 300
/** An agent that is doing something. Anything else (done, waiting, idle, gone) counts as finished. */
const BUSY = new Set(['working', 'running', 'thinking', 'busy', 'starting'])

export const DEFAULT_NOTIFY: NotifyPrefs = { level: 'all', quiet: { on: false, from: 19, to: 9 } }

/** What a notification is about: `important` ones still show when the level is "important". */
export type NotifyCategory = 'message' | 'important'

/** Inside quiet hours (from:00 to to:00, wrapping past midnight). */
export function inQuiet(p: NotifyPrefs, now = new Date()): boolean {
  if (!p.quiet.on || p.quiet.from === p.quiet.to) return false
  const h = now.getHours()
  return p.quiet.from < p.quiet.to ? h >= p.quiet.from && h < p.quiet.to : h >= p.quiet.from || h < p.quiet.to
}

export function allows(p: NotifyPrefs, cat: NotifyCategory, now = new Date()): boolean {
  if (inQuiet(p, now)) return false
  return p.level === 'all' || cat === 'important'
}

export function setupExtras(
  ctx: PeerCtx & {
    /** Ask one of my sessions to summarise itself and send it to a colleague. */
    shareContext: (peerId: string, sessionId: string, note?: string) => Promise<void>
    /** For tests: the agent list. */
    agents?: () => Promise<LocalAgent[]>
    /** Whether a notification would be shown now; due reminders wait while it is false (focus, quiet hours). */
    canNotify?: (cat: NotifyCategory) => boolean
  }
) {
  const { host } = ctx
  let reminders: Reminder[] = []
  let watches: Watch[] = []
  let prefs: NotifyPrefs = { ...DEFAULT_NOTIFY, quiet: { ...DEFAULT_NOTIFY.quiet } }
  let timer: ReturnType<typeof setInterval> | null = null
  let ticking = false
  const agents = ctx.agents ?? listLocalAgents

  const saveReminders = () => host.storage.set('reminders', plain(reminders) as never)
  const saveWatches = () => host.storage.set('watches', plain(watches) as never)

  async function addReminder(input: { text: string; due: number; peerId?: string | null; roomId?: string | null; messageId?: string | null }) {
    const text = String(input.text ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_TEXT)
    if (!text) throw new Error('Nothing to be reminded about.')
    const due = Number(input.due)
    if (!Number.isFinite(due) || due <= Date.now()) throw new Error('Pick a time in the future.')
    const r: Reminder = {
      id: `r-${randomUUID().slice(0, 8)}`,
      text,
      due,
      createdAt: Date.now(),
      ...(input.peerId ? { peerId: String(input.peerId), peerName: ctx.peerName(String(input.peerId)) } : {}),
      ...(input.roomId ? { roomId: String(input.roomId) } : {}),
      ...(input.messageId ? { messageId: String(input.messageId) } : {})
    }
    reminders = [...reminders, r].sort((a, b) => a.due - b.due).slice(-MAX_REMINDERS)
    await saveReminders()
    ctx.changed()
    return reminders
  }

  async function removeReminder(id: string) {
    reminders = reminders.filter((r) => r.id !== id)
    await saveReminders()
    ctx.changed()
    return reminders
  }

  async function addWatch(input: { sessionId: string; title?: string; peerId: string; note?: string }) {
    const peer = ctx.connected().find((c) => c.peerId === input.peerId)
    if (!peer) throw new Error('Not connected to that colleague.')
    const sessionId = String(input.sessionId ?? '').slice(0, 80)
    if (!sessionId) throw new Error('Pick one of your agent sessions.')
    const list = await agents().catch(() => [] as LocalAgent[])
    const a = list.find((x) => x.sessionId === sessionId)
    if (!a) throw new Error('That session is not running on this laptop.')
    const w: Watch = {
      id: `w-${randomUUID().slice(0, 8)}`,
      sessionId,
      title: String(input.title || a.title || 'Agent session').slice(0, 80),
      peerId: peer.peerId,
      peerName: peer.name,
      note: String(input.note ?? '')
        .trim()
        .slice(0, MAX_TEXT),
      createdAt: Date.now(),
      // Already idle when you set it up: wait for it to start working, then finish.
      sawBusy: BUSY.has(a.state)
    }
    watches = [...watches.filter((x) => !(x.sessionId === sessionId && x.peerId === peer.peerId)), w].slice(-MAX_WATCHES)
    await saveWatches()
    ctx.changed()
    return watches
  }

  async function removeWatch(id: string) {
    watches = watches.filter((w) => w.id !== id)
    await saveWatches()
    ctx.changed()
    return watches
  }

  async function setPrefs(input: Partial<{ level: NotifyPrefs['level']; quiet: Partial<NotifyPrefs['quiet']> }>) {
    const next: NotifyPrefs = { level: prefs.level, quiet: { ...prefs.quiet } }
    if (input.level === 'all' || input.level === 'important') next.level = input.level
    const q = input.quiet ?? {}
    if (typeof q.on === 'boolean') next.quiet.on = q.on
    const hour = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 23 ? (v as number) : null)
    if (hour(q.from) !== null) next.quiet.from = hour(q.from)!
    if (hour(q.to) !== null) next.quiet.to = hour(q.to)!
    prefs = next
    await host.storage.set('notifyPrefs', plain(prefs) as never)
    ctx.changed()
    return prefs
  }

  async function tick() {
    if (ticking) return
    ticking = true
    try {
      const now = Date.now()
      // Keep due reminders until they can be shown, so focus or quiet hours defer them instead of dropping them.
      const due = !ctx.canNotify || ctx.canNotify('important') ? reminders.filter((r) => r.due <= now) : []
      if (due.length) {
        reminders = reminders.filter((r) => r.due > now)
        await saveReminders()
        for (const r of due) ctx.notify('Reminder', r.peerName ? `${r.peerName}: ${r.text}` : r.text, 'important')
        ctx.changed()
      }
      if (watches.length) await checkWatches()
    } finally {
      ticking = false
    }
  }

  async function checkWatches() {
    const list = await agents().catch(() => null)
    if (!list) return
    const fired: Watch[] = []
    let dirty = false
    for (const w of watches) {
      const a = list.find((x) => x.sessionId === w.sessionId)
      const busy = !!a && BUSY.has(a.state)
      if (busy && !w.sawBusy) {
        w.sawBusy = true
        dirty = true
      } else if (!busy && w.sawBusy) fired.push(w)
    }
    if (!fired.length) {
      if (dirty) await saveWatches()
      return
    }
    watches = watches.filter((w) => !fired.includes(w))
    await saveWatches()
    for (const w of fired) {
      try {
        if (!ctx.connected().some((c) => c.peerId === w.peerId)) throw new Error(`${w.peerName} is no longer connected`)
        await ctx.shareContext(w.peerId, w.sessionId, w.note)
        ctx.notify(w.peerName, `"${w.title}" finished: asked it to send ${w.peerName} its summary`, 'important')
      } catch (e) {
        ctx.notify('Knock Knock', `Couldn't send "${w.title}" to ${w.peerName}: ${(e as Error).message}`, 'important')
      }
    }
    ctx.changed()
  }

  return {
    async start() {
      const r = await host.storage.get('reminders')
      if (Array.isArray(r)) reminders = r as unknown as Reminder[]
      const w = await host.storage.get('watches')
      if (Array.isArray(w)) watches = w as unknown as Watch[]
      const p = await host.storage.get('notifyPrefs')
      if (p && typeof p === 'object') {
        const x = p as unknown as NotifyPrefs
        prefs = { level: x.level === 'important' ? 'important' : 'all', quiet: { ...DEFAULT_NOTIFY.quiet, ...(x.quiet ?? {}) } }
      }
      timer = setInterval(() => void tick().catch((e) => ctx.log(`extras: ${(e as Error).message}`)), Number(process.env.KNOCK_TICK_MS) || TICK_MS)
      void tick().catch(() => {})
    },
    stop() {
      if (timer) clearInterval(timer)
    },
    view: (): ExtrasState => ({ reminders, watches, prefs }),
    prefs: () => prefs,
    addReminder,
    removeReminder,
    addWatch,
    removeWatch,
    setPrefs,
    /** For tests. */
    tick
  }
}
