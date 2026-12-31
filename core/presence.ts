// Status and focus, and (only when this person turns them on) which agents are working and which
// files have uncommitted changes. Sent to connected colleagues on 0.5 over signed /presence.
// When both sides changed the same file in the same repo, both get a heads-up.
import { editsIn, overlaps } from './gitops'
import { listLocalAgents, listWorktrees } from './agents'
import { plain, V5, type PeerCtx } from './ctx'

const BROADCAST_MS = 60000
const EDITS_TTL_MS = 45000
const AGENT_WINDOW_MS = 3 * 3600 * 1000
const MAX_TEXT = 120

const DEFAULT: MyStatus = { text: '', focus: false, until: null, shareAgents: false, shareEdits: false }

export function setupPresence(ctx: PeerCtx) {
  const { host } = ctx
  let status: MyStatus = { ...DEFAULT }
  const theirs = new Map<string, Presence>()
  let collisions: Collision[] = []
  const warned = new Set<string>()
  let myEdits: { at: number; edits: RepoEdits[] } | null = null
  let timer: ReturnType<typeof setInterval> | null = null

  const focused = () => status.focus && (!status.until || status.until > Date.now())

  async function editsNow(): Promise<RepoEdits[]> {
    if (myEdits && Date.now() - myEdits.at < EDITS_TTL_MS) return myEdits.edits
    const paths = await listWorktrees()
      .then((w) => w.map((x) => x.path))
      .catch(() => [] as string[])
    const edits = await editsIn(paths)
    myEdits = { at: Date.now(), edits }
    return edits
  }

  async function build(): Promise<Presence> {
    const p: Presence = { text: status.text, focus: focused(), until: focused() ? status.until : null, at: Date.now() }
    if (status.shareAgents) {
      const agents = await listLocalAgents().catch(() => [])
      p.agents = agents
        .filter((a) => Date.now() - a.updatedAt < AGENT_WINDOW_MS)
        .slice(0, 6)
        .map((a) => ({ title: a.title.slice(0, 80), state: a.state.slice(0, 20), repo: a.repo.slice(0, 60) }))
    }
    if (status.shareEdits) p.edits = await editsNow()
    return p
  }

  async function broadcast() {
    const targets = ctx.connected().filter((c) => c.pv >= V5 && c.online)
    if (!targets.length) return
    const p = plain(await build())
    await Promise.all(targets.map((c) => ctx.send(c.peerId, '/presence', { presence: p }, 4000).catch(() => {})))
  }

  async function sendTo(peerId: string) {
    if (ctx.pv(peerId) < V5) return
    await ctx.send(peerId, '/presence', { presence: plain(await build()) }, 4000).catch(() => {})
  }

  function cleanEdits(v: unknown): RepoEdits[] {
    if (!Array.isArray(v)) return []
    return v.slice(0, 10).flatMap((e) => {
      const r = e as Record<string, unknown>
      if (typeof r?.key !== 'string' || !Array.isArray(r.files)) return []
      return [
        {
          key: r.key.slice(0, 40),
          repo: String(r.repo ?? '').slice(0, 80),
          branch: String(r.branch ?? '').slice(0, 80),
          files: r.files.slice(0, 100).map((f) => String(f).slice(0, 300))
        }
      ]
    })
  }

  async function recompute() {
    const withEdits = [...theirs.entries()].filter(([, p]) => p.edits?.length)
    if (!withEdits.length) {
      if (collisions.length) {
        collisions = []
        ctx.changed()
      }
      return
    }
    const mine = await editsNow()
    const next: Collision[] = []
    for (const [peerId, p] of withEdits) {
      for (const o of overlaps(mine, p.edits ?? [])) next.push({ peerId, name: ctx.peerName(peerId), repo: o.repo, files: o.files })
    }
    for (const c of next) {
      const key = `${c.peerId}|${c.repo}|${c.files.join(',')}`
      if (warned.has(key)) continue
      warned.add(key)
      ctx.notify(c.name, `Also editing ${c.files.length === 1 ? c.files[0] : `${c.files.length} of your files`} in ${c.repo}`, 'important')
    }
    const changed = JSON.stringify(next) !== JSON.stringify(collisions)
    collisions = next
    if (changed) ctx.changed()
  }

  ctx.handleSigned('/presence', async (body, peerId) => {
    const r = (body.presence ?? {}) as Record<string, unknown>
    const p: Presence = {
      text: String(r.text ?? '').slice(0, MAX_TEXT),
      focus: r.focus === true,
      until: Number.isFinite(r.until) ? Number(r.until) : null,
      at: Date.now()
    }
    if (Array.isArray(r.agents)) {
      p.agents = r.agents.slice(0, 6).map((a) => {
        const x = a as Record<string, unknown>
        return { title: String(x?.title ?? '').slice(0, 80), state: String(x?.state ?? '').slice(0, 20), repo: String(x?.repo ?? '').slice(0, 60) }
      })
    }
    const edits = cleanEdits(r.edits)
    if (edits.length) p.edits = edits
    theirs.set(peerId, p)
    ctx.changed()
    void recompute().catch(() => {})
    return { ok: true }
  })

  async function set(input: Partial<MyStatus>) {
    const next = { ...status }
    if (typeof input.text === 'string') next.text = input.text.trim().slice(0, MAX_TEXT)
    if (typeof input.focus === 'boolean') next.focus = input.focus
    if (input.until === null || Number.isFinite(input.until)) next.until = input.until ?? null
    if (!next.focus) next.until = null
    if (typeof input.shareAgents === 'boolean') next.shareAgents = input.shareAgents
    if (typeof input.shareEdits === 'boolean') next.shareEdits = input.shareEdits
    status = next
    await host.storage.set('status', plain(status) as never)
    ctx.changed()
    void broadcast()
  }

  return {
    async start() {
      const v = await host.storage.get('status')
      if (v && typeof v === 'object') status = { ...DEFAULT, ...(v as unknown as MyStatus) }
      timer = setInterval(() => {
        if (status.focus && status.until && status.until <= Date.now()) void set({ focus: false })
        else void broadcast()
        if (theirs.size) void recompute().catch(() => {})
      }, BROADCAST_MS)
      void broadcast()
    },
    stop() {
      if (timer) clearInterval(timer)
    },
    status: () => ({ ...status, focus: focused() }),
    focused,
    set,
    sendTo,
    of: (peerId: string) => theirs.get(peerId) ?? null,
    collisions: () => collisions,
    forget(peerId: string) {
      theirs.delete(peerId)
      collisions = collisions.filter((c) => c.peerId !== peerId)
    },
    /** For tests: refresh my own edits now. */
    refresh: async () => {
      myEdits = null
      await recompute()
    }
  }
}
