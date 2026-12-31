// Team rooms. The colleague who creates a room is its hub: members send to the hub, and the hub
// relays to everyone else. So members only need a connection with the hub, not with each other,
// and every hop is still a signed (and on 0.4+ encrypted) call between two connected laptops.
// The hub vouches for who wrote what; the room says which colleague is the hub.
import { randomBytes, randomUUID } from 'node:crypto'

/** Slack-style channel name for notifications: "Payments squad" → payments-squad. */
const channel = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'room'
import { plain, V5, type PeerCtx } from './ctx'

const MAX_ROOMS = 30
const MAX_ROOM_MESSAGES = 400
const MAX_TEXT = 8000

/** "@sagar", "@sagar.p", "@here" or "@everyone": does this text call out the person named `myName`?
 *  Matches the first word of the name, or the whole name without spaces, case-insensitively. */
export function mentions(text: string, myName: string): boolean {
  const tags = [...text.toLowerCase().matchAll(/(?:^|[^\w@])@([\w.-]+)/g)].map((m) => m[1].replace(/[.-]+$/, ''))
  if (!tags.length) return false
  if (tags.some((t) => t === 'here' || t === 'everyone' || t === 'channel')) return true
  const n = myName.toLowerCase().replace(/\(.*?\)/g, '').trim()
  const first = n.split(/\s+/)[0] ?? ''
  const whole = n.replace(/\s+/g, '')
  return tags.some((t) => (first.length >= 2 && t === first) || (whole.length >= 2 && t === whole))
}

export function setupRooms(ctx: PeerCtx) {
  const { host } = ctx
  let rooms: Record<string, Room> = {}
  let viewing: string | null = null

  const save = () => host.storage.set('rooms', plain(rooms) as never)
  const post = (roomId: string) => {
    host.panels.post('room.changed', { roomId })
    ctx.changed()
  }
  const clean = (s: unknown, max: number) => String(s ?? '').trim().slice(0, max)
  const wire = (r: Room) => ({ id: r.id, name: r.name, members: r.members.map((m) => m.name) })

  /** Everyone in the room except `exceptPeerId`, that I (the hub) can reach. */
  const fanOut = (r: Room, path: string, body: Record<string, unknown>, exceptPeerId?: string) =>
    Promise.all(
      r.members
        .filter((m) => m.peerId && m.peerId !== exceptPeerId)
        .map((m) => ctx.sendOrQueue(m.peerId!, path, body, { roomId: r.id }).catch((e) => ctx.log(`room relay to ${m.name}: ${(e as Error).message}`)))
    )

  async function append(r: Room, m: RoomMessage, fromName?: string) {
    if (r.messages.some((x) => x.id === m.id)) return false
    if (!m.mine && mentions(m.text, ctx.me().name)) m.mention = true
    r.messages = [...r.messages, m].slice(-MAX_ROOM_MESSAGES)
    if (!m.mine && viewing !== r.id) {
      r.unread += 1
      if (m.mention) ctx.notify(`${fromName ?? m.author} in #${channel(r.name)}`, `Mentioned you: ${m.text}`, 'important')
      else ctx.notify(`#${channel(r.name)}`, `${fromName ?? m.author}: ${m.text}`)
    }
    await save()
    post(r.id)
    return true
  }

  async function create(name: string, peerIds: string[]): Promise<Room> {
    const n = clean(name, 60)
    if (!n) throw new Error('Give the room a name.')
    const ids = [...new Set(peerIds)]
    const list = ctx.connected().filter((c) => ids.includes(c.peerId))
    if (!list.length) throw new Error('Pick at least one colleague.')
    const old = list.filter((c) => c.pv < V5)
    if (old.length) throw new Error(`${old.map((c) => c.name).join(', ')} need Knock Knock 0.5 for rooms.`)
    if (Object.keys(rooms).length >= MAX_ROOMS) throw new Error(`You can be in up to ${MAX_ROOMS} rooms.`)
    const r: Room = {
      id: `r-${randomBytes(4).toString('hex')}`,
      name: n,
      hub: 'me',
      hubName: ctx.me().name,
      members: list.map((c) => ({ peerId: c.peerId, name: c.name })),
      messages: [],
      unread: 0,
      createdAt: Date.now()
    }
    rooms[r.id] = r
    await save()
    const invite = { room: { ...wire(r), members: [ctx.me().name, ...r.members.map((m) => m.name)] } }
    await fanOut(r, '/room-invite', invite)
    post(r.id)
    return r
  }

  async function send(roomId: string, text: string): Promise<Room> {
    const r = rooms[roomId]
    if (!r) throw new Error('That room is gone.')
    const t = clean(text, MAX_TEXT)
    if (!t) return r
    const m: RoomMessage = { id: randomUUID(), author: ctx.me().name, mine: true, text: t, at: Date.now() }
    if (r.hub === 'me') {
      await fanOut(r, '/room-msg', { roomId, message: { id: m.id, author: m.author, text: t } })
    } else {
      await ctx.sendOrQueue(r.hub, '/room-post', { roomId, message: { id: m.id, text: t } }, { roomId })
    }
    await append(r, m)
    return r
  }

  async function leave(roomId: string) {
    const r = rooms[roomId]
    if (!r) return
    delete rooms[roomId]
    await save()
    if (r.hub === 'me') await fanOut(r, '/room-close', { roomId })
    else await ctx.send(r.hub, '/room-leave', { roomId }, 4000).catch(() => {})
    post(roomId)
  }

  // ---- peer endpoints ------------------------------------------------------------------------
  ctx.handleSigned('/room-invite', async (body, peerId) => {
    const w = body.room as Record<string, unknown> | undefined
    const id = clean(w?.id, 20)
    if (!/^r-[0-9a-f]{8}$/.test(id)) throw new Error('bad_room')
    const existing = rooms[id]
    if (existing && existing.hub !== peerId) throw new Error('bad_room')
    const hubName = ctx.peerName(peerId) || 'Colleague'
    const names = Array.isArray(w?.members) ? w.members.map((x) => clean(x, 80)).filter(Boolean).slice(0, 50) : []
    const me = ctx.me().name
    const members = names.filter((x) => x !== me).map((x) => ({ peerId: x === hubName ? peerId : null, name: x }))
    if (!members.some((m) => m.peerId === peerId)) members.unshift({ peerId, name: hubName })
    rooms[id] = existing
      ? { ...existing, name: clean(w?.name, 60) || existing.name, members }
      : { id, name: clean(w?.name, 60) || 'Room', hub: peerId, hubName, members, messages: [], unread: 0, createdAt: Date.now() }
    await save()
    if (!existing) ctx.notify(`#${channel(rooms[id].name)}`, `${hubName} added you`)
    post(id)
    return { ok: true }
  })

  /** Hub only: a member's message, relayed to the rest. */
  ctx.handleSigned('/room-post', async (body, peerId) => {
    const r = rooms[clean(body.roomId, 20)]
    if (!r || r.hub !== 'me') throw new Error('unknown_room')
    const member = r.members.find((m) => m.peerId === peerId)
    if (!member) throw new Error('not_a_member')
    const raw = body.message as Record<string, unknown> | undefined
    const text = clean(raw?.text, MAX_TEXT)
    if (!raw || typeof raw.id !== 'string' || !text) throw new Error('bad_message')
    const m: RoomMessage = { id: clean(raw.id, 64), author: ctx.peerName(peerId) || member.name, mine: false, text, at: Date.now() }
    if (await append(r, m)) await fanOut(r, '/room-msg', { roomId: r.id, message: { id: m.id, author: m.author, text } }, peerId)
    return { ok: true }
  })

  /** Member side: only the room's hub may speak for the room. */
  ctx.handleSigned('/room-msg', async (body, peerId) => {
    const r = rooms[clean(body.roomId, 20)]
    if (!r || r.hub !== peerId) throw new Error('unknown_room')
    const raw = body.message as Record<string, unknown> | undefined
    const text = clean(raw?.text, MAX_TEXT)
    if (!raw || typeof raw.id !== 'string' || !text) throw new Error('bad_message')
    const author = clean(raw.author, 80) || r.hubName
    await append(r, { id: clean(raw.id, 64), author, mine: false, text, at: Date.now() }, author === r.hubName ? author : `${author} (via ${r.hubName})`)
    return { ok: true }
  })

  ctx.handleSigned('/room-leave', async (body, peerId) => {
    const r = rooms[clean(body.roomId, 20)]
    if (!r || r.hub !== 'me') throw new Error('unknown_room')
    const who = r.members.find((m) => m.peerId === peerId)
    r.members = r.members.filter((m) => m.peerId !== peerId)
    await save()
    const update = { room: { ...wire(r), members: [ctx.me().name, ...r.members.map((m) => m.name)] } }
    await fanOut(r, '/room-invite', update)
    if (who) {
      const note: RoomMessage = { id: randomUUID(), author: 'Knock Knock', mine: false, text: `${who.name} left the room.`, at: Date.now() }
      await append(r, note)
      await fanOut(r, '/room-msg', { roomId: r.id, message: { id: note.id, author: note.author, text: note.text } })
    }
    return { ok: true }
  })

  ctx.handleSigned('/room-close', async (body, peerId) => {
    const id = clean(body.roomId, 20)
    const r = rooms[id]
    if (!r || r.hub !== peerId) throw new Error('unknown_room')
    delete rooms[id]
    await save()
    ctx.notify(`#${channel(r.name)}`, `${r.hubName} closed this channel`)
    post(id)
    return { ok: true }
  })

  // ---- panel requests --------------------------------------------------------------------------
  host.panels.handle('room.get', async ({ roomId }) => (rooms[roomId] ? plain(rooms[roomId]) : null))
  host.panels.handle('room.send', async ({ roomId, text }) => plain(await send(roomId, text)))
  host.panels.handle('room.view', async ({ roomId }) => {
    viewing = roomId
    return { ok: true as const }
  })

  return {
    async start() {
      const v = await host.storage.get('rooms')
      rooms = v && typeof v === 'object' ? (v as unknown as Record<string, Room>) : {}
    },
    list: (): Room[] =>
      Object.values(rooms)
        .map((r) => ({ ...r, messages: r.messages.slice(-1) }))
        .sort((a, b) => (b.messages[0]?.at ?? b.createdAt) - (a.messages[0]?.at ?? a.createdAt)),
    all: () => Object.values(rooms),
    get: (id: string) => rooms[id] ?? null,
    unread: () => Object.values(rooms).reduce((n, r) => n + r.unread, 0),
    create,
    send,
    leave,
    async read(roomId: string) {
      const r = rooms[roomId]
      if (r?.unread) {
        r.unread = 0
        await save()
      }
    },
    async peerRemoved(peerId: string) {
      let dirty = false
      for (const r of Object.values(rooms)) {
        if (r.hub === peerId) {
          delete rooms[r.id]
          dirty = true
        } else if (r.hub === 'me' && r.members.some((m) => m.peerId === peerId)) {
          r.members = r.members.filter((m) => m.peerId !== peerId)
          dirty = true
        }
      }
      if (dirty) await save()
    },
    async prune(cutoff: number) {
      for (const r of Object.values(rooms)) r.messages = r.messages.filter((m) => m.at >= cutoff)
      await save()
    }
  }
}
