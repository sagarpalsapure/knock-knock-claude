// Knock Knock core. The background daemon (src/daemon.ts) keeps it running, so this laptop stays
// discoverable and can receive messages between Claude sessions.
//
// Trust model:
// - Beacons and /hello are unauthenticated hints. They can introduce a new peer, but never change
//   a linked peer's address, name or state.
// - A knock is an X25519 key exchange (core/secure.ts). After it, every request between the two
//   laptops is signed with the derived link key and every answer is signed back. The key is
//   never sent.
// - A linked peer's address changes only after the new address answers a signed challenge
//   (/verify), or when a correctly signed request arrives from it.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { hostname, userInfo } from 'node:os'
import type { HostApi } from './host-api'
import { setupArchive } from './archive'
import { allows, setupExtras, type NotifyCategory } from './extras'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { V5, plain, type OutRef, type PeerCtx } from './ctx'
import { checkWire, readForSend, reveal, saveIncoming, formatSize } from './files'
import { setupHandoffs } from './handoffs'
import { Outbox } from './outbox'
import { setupPresence } from './presence'
import { setupRooms } from './rooms'
import {
  isLocalNetwork,
  lanAddresses,
  LanNode,
  MIN_PROTOCOL,
  PEER_TTL_MS,
  PeerError,
  PREFERRED_HTTP_PORT,
  PROTOCOL,
  SEAL_PROTOCOL,
  postJson,
  postJsonRaw,
  signedPost,
  SignedReply,
  type PeerSeen,
  type SignedFrom,
  type Signer
} from './lan'
import { deriveLinkKey, inviteProof, isPublicKey, newKeyPair, NonceCache, pairingCode, verifyRequest, verifyResponse } from './secure'

type StoredLink = {
  v: 2
  peerId: string
  name: string
  state: LinkState
  ip: string
  port: number
  since: number
  unread: number
  /** Link key (hex), known once both public keys are: incoming and connected links. */
  key?: string
  myPub?: string
  /** Kept only while our knock waits for an answer. */
  myPriv?: string
  theirPub?: string
  /** Their protocol, raised only on signed evidence or at the knock; 3+ means encrypted. */
  pv?: number
}

const MAX_MESSAGES = 300
const MAX_TEXT = 8000
const STATUS_ID = 'knock-knock-status'
const VERIFY_EVERY_MS = 15000
const OUTBOX_RETRY_MS = 30000
/**
 * Many office Wi-Fi networks drop UDP broadcasts between laptops but pass direct HTTP, so
 * beacons alone would show a connected colleague as offline while messages still arrive.
 * Every KEEPALIVE_MS we ping each connected colleague we have not heard from recently, at the
 * address they proved. The ping is signed both ways, so it is real evidence, and the receiving
 * side marks us online too (connectedOnly → proven).
 */
const KEEPALIVE_MS = 4000
/** Quick reactions on messages and handoff cards. */
export const REACTIONS = ['👍', '✅', '👀', '❤️', '😂', '🎉', '🙏']
/** Everything to stop on deactivate (tests run two workers in one process). */
const cleanups = new Set<() => unknown>()

export default function activate(host: HostApi): void {
  const peers = new Map<string, LanPeer>()
  /** Peers found through Tailscale (their /hello answered on a tailnet address). */
  const viaTailscale = new Set<string>()
  let links: Record<string, StoredLink> = {}
  let selfId = ''
  let displayName = ''
  let viewing: string | null = null
  let notice: string | null = null
  const nonces = new NonceCache()
  const lastVerify = new Map<string, number>()
  const lastWarning = new Map<string, number>()
  /** Latest chat line per colleague, for the chat list. */
  const lastLine = new Map<string, { text: string; at: number; from: 'me' | 'them' }>()
  const preview = (m: ChatMessage) => ({
    text: m.deleted
      ? 'Message deleted'
      : m.file
        ? `File: ${m.file.name}`
        : m.code
          ? `‹code› ${m.text.split('\n')[0].slice(0, 60)}`
          : `${m.status === 'queued' ? '(queued) ' : ''}${m.text.slice(0, 120)}`,
    at: m.at,
    from: m.from
  })
  const machine = hostname().replace(/\.local$/, '')

  const defaultName = () => {
    let user = ''
    try {
      user = userInfo().username
    } catch {
      // no user name available
    }
    return user ? `${user} (${machine})` : machine
  }
  const me = () => ({ id: selfId, name: displayName || defaultName(), host: machine })

  const log = (msg: string) => console.log(`[knock-knock] ${msg}`)
  /** Focus mode holds notifications back; the panel and status bar still count everything. */
  // Notifications read like Slack's: the title is who, the body one short line. A burst from the
  // same sender becomes one notification ("3 new · latest line") instead of a stack of them.
  const pending = new Map<string, { title: string; bodies: string[]; timer: ReturnType<typeof setTimeout> }>()
  const lastShown = new Map<string, number>()
  const BURST_MS = 2500
  const QUIET_MS = 8000
  const show = (key: string) => {
    const p = pending.get(key)
    pending.delete(key)
    if (!p || presence?.focused()) return
    lastShown.set(key, Date.now())
    const last = p.bodies[p.bodies.length - 1] ?? ''
    const body = p.bodies.length > 1 ? `${p.bodies.length} new · ${last}` : last
    void host.host.call('notifications.show', { title: p.title, body: body || undefined }).catch(() => {})
  }
  /** Whether a notification in this category would be shown right now (not focused, prefs allow it). */
  const canNotify = (cat: NotifyCategory) => !presence?.focused() && (!extras || allows(extras.prefs(), cat))
  const notify = (title: string, body?: string, cat: NotifyCategory = 'message') => {
    if (!canNotify(cat)) return
    const key = title
    const line = (body ?? '').replace(/\s+/g, ' ').trim()
    const short = line.length > 120 ? `${line.slice(0, 119)}…` : line
    const p = pending.get(key)
    if (p) {
      p.bodies.push(short)
      return
    }
    // Wait a moment to gather a burst; wait longer if this sender just notified.
    const recent = Date.now() - (lastShown.get(key) ?? 0) < QUIET_MS
    pending.set(key, { title, bodies: [short], timer: setTimeout(() => show(key), recent ? QUIET_MS : BURST_MS) })
  }

  // ---- storage -------------------------------------------------------------------------
  const saveLinks = () => host.storage.set('links', JSON.parse(JSON.stringify(links)) as never)
  const chatKey = (peerId: string) => `chat:${peerId}`
  async function readChat(peerId: string): Promise<ChatMessage[]> {
    const v = await host.storage.get(chatKey(peerId))
    return Array.isArray(v) ? (v as unknown as ChatMessage[]) : []
  }
  async function writeChat(peerId: string, list: ChatMessage[]) {
    await host.storage.set(chatKey(peerId), plain(list.slice(-MAX_MESSAGES)) as unknown as never)
    if (list.length) lastLine.set(peerId, preview(list[list.length - 1]))
    else lastLine.delete(peerId)
  }
  /** Changes one stored message and tells the panel. Returns null when there's no such message. */
  async function updateChat(peerId: string, id: string, fn: (m: ChatMessage) => boolean | void): Promise<ChatMessage[] | null> {
    const list = await readChat(peerId)
    const m = list.find((x) => x.id === id)
    if (!m || fn(m) === false) return null
    await writeChat(peerId, list)
    host.panels.post('chat.updated', plain({ peerId, message: m }))
    return list
  }
  async function appendChat(peerId: string, message: ChatMessage): Promise<ChatMessage[]> {
    const list = await readChat(peerId)
    if (list.some((m) => m.id === message.id)) return list
    list.push(message)
    const trimmed = list.slice(-MAX_MESSAGES)
    await host.storage.set(chatKey(peerId), trimmed as unknown as never)
    lastLine.set(peerId, preview(message))
    host.panels.post('chat.message', { peerId, message })
    return trimmed
  }

  // ---- state for the panel ---------------------------------------------------------------
  function isOnline(p: LanPeer | undefined) {
    return !!p && Date.now() - p.lastSeen < PEER_TTL_MS
  }
  function state(): LanState {
    const peerList = [...peers.values()]
      .map((p) => {
        const l = links[p.id]
        // A linked peer always shows the name and address it proved, never a beacon's.
        return l
          ? { ...p, name: l.name, ip: l.ip, port: l.port, online: isOnline(p), outdated: false, ...(viaTailscale.has(p.id) ? { via: 'tailscale' as const } : {}) }
          : { ...p, online: isOnline(p), outdated: (p.v ?? 0) < MIN_PROTOCOL, ...(viaTailscale.has(p.id) ? { via: 'tailscale' as const } : {}) }
      })
      .filter((p) => p.online || links[p.id])
      .sort((a, b) => a.name.localeCompare(b.name))
    const linkList: LanLink[] = Object.values(links)
      .map((l) => ({
        peerId: l.peerId,
        name: l.name,
        state: l.state,
        since: l.since,
        unread: l.unread,
        online: isOnline(peers.get(l.peerId)),
        code: l.key ? pairingCode(l.key) : null,
        encrypted: (l.pv ?? 0) >= SEAL_PROTOCOL,
        last: lastLine.get(l.peerId) ?? null,
        pv: l.pv ?? 0,
        presence: presence?.of(l.peerId) ?? null,
        queued: outbox.count(l.peerId)
      }))
      .sort((a, b) => b.since - a.since)
    return {
      me: { id: selfId, name: me().name, ips: lanAddresses().map((a) => a.ip), port: node.port, error: node.error, notice, invite: inviteView() },
      peers: peerList,
      links: linkList,
      status: presence?.status() ?? { text: '', focus: false, until: null, shareAgents: false, shareEdits: false },
      collisions: presence?.collisions() ?? [],
      digest: archive?.digest() ?? null,
      rooms: rooms?.list() ?? [],
      extras: extras?.view()
    }
  }

  let lastStatus = ''
  function changed() {
    const s = state()
    host.panels.post('state.changed', JSON.parse(JSON.stringify(s)))
    const nearby = s.peers.filter((p) => p.online).length
    const unread = s.links.reduce((n, l) => n + l.unread, 0)
    const incoming = s.links.filter((l) => l.state === 'incoming').length
    const handoffsPending = handoffs?.pendingCount() ?? 0
    const roomUnread = rooms?.unread() ?? 0
    const attention = unread + incoming + handoffsPending + roomUnread
    const text = `${presence?.focused() ? 'Paused · ' : ''}${attention ? `Knock · ${attention} new` : `Knock · ${nearby} nearby`}`
    const key = `${text}|${attention > 0}`
    if (key !== lastStatus) {
      lastStatus = key
      void host.host
        .call('statusBar.update', {
          id: STATUS_ID,
          text,
          tone: presence?.focused() ? 'neutral' : attention ? 'accent' : nearby ? 'success' : 'neutral',
          tooltip: node.error
            ? node.error
            : `${nearby} nearby · ${incoming} knock(s) · ${unread} unread · ${handoffsPending} handoff(s) waiting. Run /knock:inbox to see them.`
        })
        .catch(() => {})
    }
    return s
  }

  // ---- peers ----------------------------------------------------------------------------
  const from = () => ({ ...me(), port: node.port, v: PROTOCOL })

  function signer(l: StoredLink, withPub = false): Signer {
    if (!l.key || !node.port) throw new Error('Not connected to that colleague.')
    return { key: l.key, from: selfId, to: l.peerId, port: node.port, name: me().name, pub: withPub ? l.myPub : undefined, seal: (l.pv ?? 0) >= SEAL_PROTOCOL }
  }

  /** Beacons and /hello: hints only. */
  function sawPeer(p: PeerSeen) {
    if (p.id === selfId) return
    const prev = peers.get(p.id)
    const wasOnline = isOnline(prev)
    const link = links[p.id]
    if (link) {
      if (p.ip === link.ip && p.port === link.port) {
        peers.set(p.id, { id: p.id, name: link.name, host: prev?.host ?? p.host, ip: link.ip, port: link.port, v: p.v, lastSeen: Date.now(), online: true })
        if (!wasOnline) changed()
      } else if (link.state === 'connected') {
        // Somebody using this id at another address: believe it only if it can prove the key.
        void verifyAddress(p.id, p.ip, p.port)
      }
      return
    }
    peers.set(p.id, { ...p, lastSeen: Date.now(), online: true })
    if (!wasOnline) {
      // Introduce ourselves over HTTP: Wi-Fi often passes broadcasts one way only, so the side
      // that heard a beacon makes sure the other side learns about it too.
      void postJson(p.ip, p.port, '/hello', { from: from() }, 2500).catch(() => {})
    }
    if (!wasOnline || prev?.name !== p.name) changed()
  }

  /** Their protocol only ever goes up, and only from signed data or the knock itself. */
  function raiseProtocol(peerId: string, v: unknown) {
    const l = links[peerId]
    const n = Number(v)
    if (!l || !Number.isInteger(n) || n <= (l.pv ?? 0) || n > 99) return
    l.pv = n
    void saveLinks()
    changed()
  }

  /** A signed request or answer proved this peer is at this address. */
  function proven(peerId: string, ip: string, port: number, name?: string) {
    const l = links[peerId]
    if (!l) return
    const moved = l.ip !== ip || l.port !== port
    const renamed = !!name && name !== l.name
    if (moved || renamed) {
      Object.assign(l, { ip, port }, renamed ? { name } : {})
      void saveLinks()
    }
    const prev = peers.get(peerId)
    peers.set(peerId, { id: peerId, name: l.name, host: prev?.host ?? '', ip, port, v: PROTOCOL, lastSeen: Date.now(), online: true })
    if (moved || renamed || !isOnline(prev)) changed()
    if (l.state === 'connected' && (moved || !isOnline(prev)) && outbox.count(peerId)) void flushOutbox(peerId)
  }

  async function verifyAddress(peerId: string, ip: string, port: number) {
    const l = links[peerId]
    if (!l || l.state !== 'connected' || !l.key || !isLocalNetwork(ip)) return
    const now = Date.now()
    if (now - (lastVerify.get(peerId) ?? 0) < VERIFY_EVERY_MS) return
    lastVerify.set(peerId, now)
    try {
      const res = await signedPost(ip, port, '/verify', { challenge: randomBytes(16).toString('hex'), v: PROTOCOL }, signer(l), 3000)
      if (res.id !== peerId) return
      raiseProtocol(peerId, res.v)
      proven(peerId, ip, port, typeof res.name === 'string' ? res.name.slice(0, 80) : undefined)
      log(`${l.name} moved to ${ip}:${port} (verified)`)
    } catch {
      warnImpersonation(peerId, ip)
    }
  }

  function warnImpersonation(peerId: string, ip: string) {
    const l = links[peerId]
    if (!l) return
    const now = Date.now()
    if (now - (lastWarning.get(peerId) ?? 0) < 60000) return
    lastWarning.set(peerId, now)
    log(`ignored ${ip} claiming to be ${l.name}`)
    notify('Knock Knock security', `Blocked ${ip} pretending to be ${l.name}`, 'important')
  }

  function address(peerId: string): { ip: string; port: number } {
    const l = links[peerId]
    if (l) return { ip: l.ip, port: l.port }
    const p = peers.get(peerId)
    if (p) return { ip: p.ip, port: p.port }
    throw new Error('That colleague is not on the network right now.')
  }

  function fromBody(body: Record<string, unknown>, ip: string): PeerSeen {
    const f = body.from as Record<string, unknown> | undefined
    if (!f || typeof f.id !== 'string' || !f.id || f.id.length > 64 || !Number.isInteger(f.port)) {
      throw new Error('bad_from')
    }
    return {
      id: f.id,
      name: String(f.name ?? 'Colleague').slice(0, 80),
      host: String(f.host ?? '').slice(0, 80),
      ip,
      port: f.port as number,
      v: Number(f.v) || 0
    }
  }

  // ---- network --------------------------------------------------------------------------
  const node = new LanNode(me, sawPeer, log)
  cleanups.add(() => node.stop())

  node.setAuthenticator(({ method, path, ip, signed, raw }) => {
    if (!selfId || signed.to !== selfId) return null
    const l = links[signed.from]
    if (!l) return null
    let key = l.key
    if (!key && l.state === 'outgoing' && (path === '/accept' || path === '/decline')) {
      // Finishing our knock: the answer carries their public key and must come from where we knocked.
      if (!l.myPriv || !l.myPub || !isPublicKey(signed.pub) || ip !== l.ip) return null
      key = deriveLinkKey(l.myPriv, signed.pub, selfId, l.peerId, l.myPub)
    }
    if (!key || !verifyRequest(key, method, path, signed, raw)) return null
    if (!nonces.use(signed.from, signed.nonce, signed.ts)) return null
    return key
  })

  /** Signed and from a connected peer: the only way anything acts for a linked peer. */
  function connectedOnly(f: SignedFrom): StoredLink {
    const l = links[f.peerId]
    if (!l || l.state !== 'connected') throw new Error('not_connected')
    if (f.sealed) raiseProtocol(f.peerId, SEAL_PROTOCOL)
    // Once a colleague has sent encrypted, plaintext from them is refused: no quiet downgrade.
    else if ((l.pv ?? 0) >= SEAL_PROTOCOL) throw new Error('must_encrypt')
    proven(f.peerId, f.ip, f.port, f.name)
    return l
  }

  // ---- outbox ---------------------------------------------------------------------------------
  /** A signed call that got no answer at all (offline, timeout), as opposed to a refusal. */
  const isNetwork = (e: unknown) => !(e instanceof PeerError) && !/signature|not connected/i.test((e as Error)?.message ?? '')
  const rawSend = (peerId: string, path: string, body: Record<string, unknown>, timeoutMs?: number) => {
    const l = links[peerId]
    if (!l || l.state !== 'connected') return Promise.reject(new Error('Not connected to that colleague.'))
    return signedPost(l.ip, l.port, path, body, signer(l), timeoutMs)
  }
  const outbox = new Outbox({
    host,
    trySend: async (it) => {
      await rawSend(it.peerId, it.path, it.body, 8000)
    },
    isNetwork,
    onResult: (it, err) => void outboxResult(it.peerId, it.ref, err)
  })
  async function outboxResult(peerId: string, ref: OutRef | undefined, err: Error | null) {
    if (ref?.chatId) {
      await updateChat(peerId, ref.chatId, (m) => {
        if (err) delete m.status
        else m.status = m.status === 'read' ? 'read' : 'sent'
      })
      if (err) notify(links[peerId]?.name ?? 'Knock Knock', `Couldn't deliver: ${err.message}`, 'important')
    }
    if (ref?.threadId) await handoffs.outboxResult(ref, err)
    changed()
  }
  async function flushOutbox(peerId: string) {
    const n = await outbox.flush(peerId).catch(() => 0)
    if (n) {
      log(`outbox: sent ${n} queued item(s) to ${links[peerId]?.name ?? peerId}`)
      changed()
    }
  }
  /** Queue behind anything already waiting, so messages arrive in order. */
  async function sendOrQueue(peerId: string, path: string, body: Record<string, unknown>, ref?: OutRef): Promise<'sent' | 'queued'> {
    const l = links[peerId]
    if (!l || l.state !== 'connected') throw new Error('Not connected to that colleague.')
    if (outbox.count(peerId)) await flushOutbox(peerId)
    if (!outbox.count(peerId)) {
      try {
        await sendSigned(l, path, body)
        return 'sent'
      } catch (e) {
        if (!(e as { network?: boolean }).network) throw e
      }
    }
    await outbox.add(peerId, path, body, ref)
    changed()
    return 'queued'
  }

  const envMcp = process.env.KNOCK_MCP_PORT
  const peerCtx: PeerCtx = {
    host,
    connected: () =>
      Object.values(links)
        .filter((l) => l.state === 'connected')
        .map((l) => ({ peerId: l.peerId, name: l.name, online: isOnline(peers.get(l.peerId)), pv: l.pv ?? 0 })),
    send: rawSend,
    sendOrQueue,
    handleSigned: (path, fn) =>
      node.handleSigned(path, async (body, f) => {
        connectedOnly(f)
        return fn(body, f.peerId)
      }),
    peerName: (peerId) => links[peerId]?.name ?? peers.get(peerId)?.name ?? '',
    pv: (peerId) => links[peerId]?.pv ?? 0,
    me,
    notify,
    log,
    changed: () => void changed()
  }
  const presence = setupPresence(peerCtx)
  cleanups.add(() => presence.stop())
  const rooms = setupRooms(peerCtx)
  const handoffs = setupHandoffs({
    ...peerCtx,
    encrypted: (peerId) => (links[peerId]?.pv ?? 0) >= SEAL_PROTOCOL,
    mcpPort: envMcp !== undefined && envMcp !== '' ? Number(envMcp) : undefined,
    presence: (peerId) => presence.of(peerId),
    chat: async (peerId, text) => (await sendChat(peerId, text)).how ?? 'sent'
  })
  cleanups.add(() => handoffs.stop())
  const archive = setupArchive({
    host,
    peers: () => Object.values(links).map((l) => ({ peerId: l.peerId, name: l.name })),
    readChat,
    writeChat,
    threads: () => handoffs.threads(),
    readNotes: (peerId) => handoffs.readNotes(peerId),
    rooms: () => rooms.all(),
    history: () => handoffs.history(),
    unread: () => Object.values(links).reduce((n, l) => n + l.unread, 0) + rooms.unread(),
    pruneHandoffs: (c) => handoffs.prune(c),
    pruneRooms: (c) => rooms.prune(c),
    notify,
    focused: () => presence.focused(),
    changed: () => void changed(),
    log
  })
  cleanups.add(() => archive.stop())
  const extras = setupExtras({ ...peerCtx, canNotify, shareContext: (peerId, sessionId, note) => handoffs.shareContext(peerId, sessionId, note) })
  cleanups.add(() => extras.stop())

  node.handle('/hello', async (body, { ip }) => {
    if (body.from) sawPeer(fromBody(body, ip))
    return { ok: true, from: from() }
  })

  // An invite code (address/token) lets one person skip the Accept step: single use, one hour,
  // in memory only, and dropped after a few wrong guesses so it can't be brute-forced on the LAN.
  // The token itself never crosses the wire: the knock carries an HMAC of its own key, nonce and id
  // keyed by the token, so someone who intercepts the knock can neither reuse the token nor swap the key.
  const INVITE_MS = 60 * 60 * 1000
  let invite: { token: string; until: number; misses: number } | null = null
  function inviteView() {
    if (!invite || invite.until <= Date.now() || !node.port) return null
    const ip = lanAddresses()[0]?.ip
    return ip ? { code: `${ip}:${node.port}/${invite.token}`, until: invite.until } : null
  }
  function useInvite(given: unknown, pub: string, nonce: string, peerId: string): boolean {
    if (typeof given !== 'string' || !invite) return false
    if (invite.until <= Date.now()) {
      invite = null
      return false
    }
    const a = Buffer.from(given.toLowerCase())
    const b = Buffer.from(inviteProof(invite.token, pub, nonce, peerId))
    if (a.length === b.length && timingSafeEqual(a, b)) {
      invite = null
      return true
    }
    if (++invite.misses >= 5) invite = null
    return false
  }

  // The knock: unsigned by nature. It may create a request, or finish a crossing knock that
  // came from the address we knocked, but never touches an existing connection.
  node.handle('/connect', async (body, { ip }) => {
    const p = fromBody(body, ip)
    const pub = body.pub
    const nonce = body.nonce
    if (p.id === selfId || !isPublicKey(pub) || typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) {
      throw new Error('bad_knock')
    }
    const l = links[p.id]
    if (l?.state === 'connected') {
      if (l.key && l.myPub && l.theirPub === pub) {
        // The other half of a crossing knock that already settled here.
        return new SignedReply({ ok: true, status: 'connected', pub: l.myPub }, l.key, nonce)
      }
      warnImpersonation(p.id, ip)
      throw new Error('already_connected')
    }
    if (l?.state === 'outgoing') {
      // Both pressed Knock. Accept their key only from the address we knocked.
      if (ip !== l.ip || p.port !== l.port || !l.myPriv || !l.myPub) throw new Error('busy')
      const key = deriveLinkKey(l.myPriv, pub, selfId, p.id, l.myPub)
      Object.assign(l, { state: 'connected', key, theirPub: pub, since: Date.now(), pv: Math.max(l.pv ?? 0, p.v ?? 0) })
      delete l.myPriv
      await saveLinks()
      proven(p.id, ip, p.port)
      notify(l.name, 'You are connected', 'important')
      return new SignedReply({ ok: true, status: 'connected', pub: l.myPub }, key, nonce)
    }
    if (l?.state === 'incoming' && (l.ip !== ip || l.port !== p.port)) throw new Error('busy')
    const kp = newKeyPair()
    links[p.id] = {
      v: 2,
      peerId: p.id,
      name: p.name,
      state: 'incoming',
      ip,
      port: p.port,
      since: Date.now(),
      unread: l?.unread ?? 0,
      key: deriveLinkKey(kp.priv, pub, selfId, p.id, kp.pub),
      myPub: kp.pub,
      theirPub: pub,
      pv: p.v
    }
    await saveLinks()
    peers.set(p.id, { ...p, lastSeen: Date.now(), online: true })
    if (useInvite(body.invite, pub, nonce, p.id)) {
      // They pasted the invite code this person shared: accept for them once this answer is out.
      setTimeout(() => {
        accept(p.id)
          .then(() => notify(p.name, 'Joined with your invite code', 'important'))
          .catch((e) => log(`invite accept failed: ${(e as Error).message}`))
      }, 50)
      changed()
      return { ok: true, status: 'pending' }
    }
    changed()
    notify(p.name, 'Wants to connect', 'important')
    return { ok: true, status: 'pending' }
  })

  /** The knocker gives up before an answer. Only from the knock's own address and key. */
  node.handle('/cancel', async (body, { ip }) => {
    const p = fromBody(body, ip)
    const l = links[p.id]
    if (!l || l.state !== 'incoming' || l.theirPub !== body.pub || l.ip !== ip) throw new Error('no_knock')
    delete links[p.id]
    await saveLinks()
    changed()
    return { ok: true }
  })

  node.handleSigned('/accept', async (_body, f) => {
    const l = links[f.peerId]
    if (!l || l.state !== 'outgoing' || !l.myPriv || !l.myPub || !f.pub) throw new Error('no_knock')
    const key = deriveLinkKey(l.myPriv, f.pub, selfId, l.peerId, l.myPub)
    Object.assign(l, { state: 'connected', key, theirPub: f.pub, since: Date.now() })
    delete l.myPriv
    await saveLinks()
    raiseProtocol(f.peerId, _body.v)
    proven(f.peerId, f.ip, f.port, f.name)
    notify(l.name, 'Accepted your knock', 'important')
    return { ok: true }
  })

  node.handleSigned('/decline', async (_body, f) => {
    const l = links[f.peerId]
    if (!l || l.state !== 'outgoing') throw new Error('no_knock')
    delete links[f.peerId]
    await saveLinks()
    changed()
    notify(l.name, 'Declined your knock', 'important')
    return { ok: true }
  })

  node.handleSigned('/disconnect', async (_body, f) => {
    connectedOnly(f)
    delete links[f.peerId]
    await saveLinks()
    await forgetPeer(f.peerId)
    changed()
    return { ok: true }
  })

  async function forgetPeer(peerId: string) {
    await handoffs.peerRemoved(peerId)
    await rooms.peerRemoved(peerId)
    await outbox.drop(peerId)
    presence.forget(peerId)
  }

  node.handleSigned('/verify', async (body, f) => {
    connectedOnly(f)
    const before = links[f.peerId]?.pv ?? 0
    raiseProtocol(f.peerId, body.v)
    // They just started (or moved): send what waited for them, and our status.
    if (body.hello || (links[f.peerId]?.pv ?? 0) > before) {
      setTimeout(() => {
        void flushOutbox(f.peerId)
        void presence.sendTo(f.peerId)
      }, 300)
    }
    return { ok: true, id: selfId, name: me().name, v: PROTOCOL }
  })

  node.handleSigned('/message', async (body, f) => {
    const l = connectedOnly(f)
    const m = body.message as Record<string, unknown> | undefined
    if (!m || typeof m.id !== 'string' || typeof m.text !== 'string' || !m.text.trim()) throw new Error('bad_message')
    const message: ChatMessage = { id: m.id.slice(0, 64), from: 'them', text: m.text.slice(0, MAX_TEXT), at: Date.now() }
    const code = m.code as Record<string, unknown> | undefined
    if (code && typeof code.language === 'string') message.code = { language: code.language.replace(/[^\w+#.-]/g, '').slice(0, 20) || 'text' }
    if (typeof m.replyTo === 'string') {
      const quoted = (await readChat(f.peerId)).find((x) => x.id === m.replyTo)
      if (quoted) message.replyTo = { id: quoted.id, text: preview(quoted).text, from: quoted.from }
    }
    await appendChat(f.peerId, message)
    if (viewing !== f.peerId) {
      l.unread += 1
      await saveLinks()
      notify(l.name, message.code ? `Sent ${message.code.language} code` : message.text)
    }
    changed()
    return { ok: true }
  })

  // Read receipts: ids of my messages they have seen.
  node.handleSigned('/read', async (body, f) => {
    connectedOnly(f)
    const ids = new Set(Array.isArray(body.ids) ? body.ids.slice(0, 500).map(String) : [])
    if (!ids.size) return { ok: true }
    const list = await readChat(f.peerId)
    const hit = list.filter((m) => m.from === 'me' && ids.has(m.id) && m.status !== 'read')
    if (!hit.length) return { ok: true }
    for (const m of hit) m.status = 'read'
    await writeChat(f.peerId, list)
    for (const m of hit) host.panels.post('chat.updated', plain({ peerId: f.peerId, message: m }))
    return { ok: true }
  })

  node.handleSigned('/react', async (body, f) => {
    connectedOnly(f)
    const emoji = String(body.emoji ?? '')
    if (!REACTIONS.includes(emoji)) throw new Error('bad_reaction')
    const on = body.on === true
    if (typeof body.threadId === 'string') {
      await handoffs.setReaction(body.threadId, f.peerId, emoji, on)
      return { ok: true }
    }
    const done = await updateChat(f.peerId, String(body.id ?? ''), (m) => {
      const r: Reactions = { ...(m.reactions ?? {}) }
      const list = (r[emoji] ?? []).filter((x) => x !== 'them')
      r[emoji] = on ? [...list, 'them'] : list
      if (!r[emoji].length) delete r[emoji]
      m.reactions = r
    })
    if (!done) throw new Error('unknown_message')
    return { ok: true }
  })

  /** They edit or delete their own message: only messages that came from them. */
  node.handleSigned('/edit', async (body, f) => {
    connectedOnly(f)
    const text = String(body.text ?? '').slice(0, MAX_TEXT)
    if (!text.trim()) throw new Error('bad_message')
    const done = await updateChat(f.peerId, String(body.id ?? ''), (m) => {
      if (m.from !== 'them' || m.deleted || m.file) return false
      m.text = text
      m.edited = Date.now()
    })
    if (!done) throw new Error('unknown_message')
    changed()
    return { ok: true }
  })
  node.handleSigned('/delete', async (body, f) => {
    connectedOnly(f)
    const done = await updateChat(f.peerId, String(body.id ?? ''), (m) => {
      if (m.from !== 'them') return false
      m.deleted = true
      m.text = ''
      delete m.code
      delete m.reactions
    })
    if (!done) throw new Error('unknown_message')
    changed()
    return { ok: true }
  })

  // ---- panel requests -------------------------------------------------------------------
  async function connectTo(peerId: string, inviteToken?: string): Promise<LanState> {
    const existing = links[peerId]
    if (existing?.state === 'connected') return state()
    if (existing?.state === 'incoming') return accept(peerId)
    if (existing?.state === 'outgoing') return state()
    const peer = peers.get(peerId)
    if (peer && (peer.v ?? 0) < MIN_PROTOCOL) throw new Error(`${peer.name} needs to update Knock Knock to 0.3 or later first.`)
    const { ip, port } = address(peerId)
    const kp = newKeyPair()
    const nonce = randomBytes(16).toString('hex')
    links[peerId] = {
      v: 2,
      peerId,
      name: peer?.name ?? 'Colleague',
      pv: peer?.v,
      state: 'outgoing',
      ip,
      port,
      since: Date.now(),
      unread: 0,
      myPriv: kp.priv,
      myPub: kp.pub
    }
    await saveLinks()
    changed()
    try {
      const a = await postJsonRaw(ip, port, '/connect', { from: from(), pub: kp.pub, nonce, ...(inviteToken ? { invite: inviteProof(inviteToken, kp.pub, nonce, selfId) } : {}) })
      if (a.json.status === 'connected') {
        // They had knocked on us too: their answer must be signed with the key we now share.
        const theirPub = a.json.pub
        if (!isPublicKey(theirPub)) throw new Error('bad answer')
        const key = deriveLinkKey(kp.priv, theirPub, selfId, peerId, kp.pub)
        if (!verifyResponse(key, '/connect', nonce, a.status, a.text, a.headers['x-kk-sig'])) throw new Error('bad_response_signature')
        const l = links[peerId]
        if (l?.state === 'outgoing') {
          Object.assign(l, { state: 'connected', key, theirPub, since: Date.now() })
          delete l.myPriv
          await saveLinks()
        }
      }
    } catch (e) {
      if (links[peerId]?.state === 'outgoing') delete links[peerId]
      await saveLinks()
      changed()
      throw new Error(`Could not reach ${peer?.name ?? 'that colleague'}: ${(e as Error).message}`)
    }
    return changed()
  }

  async function accept(peerId: string): Promise<LanState> {
    const l = links[peerId]
    if (!l || l.state !== 'incoming') return state()
    await signedPost(l.ip, l.port, '/accept', { v: PROTOCOL }, signer(l, true))
    l.state = 'connected'
    l.since = Date.now()
    await saveLinks()
    return changed()
  }

  async function dropLink(peerId: string): Promise<LanState> {
    const l = links[peerId]
    if (!l) return state()
    delete links[peerId]
    await saveLinks()
    await forgetPeer(peerId)
    // Tell the other side, but don't fail if it is offline.
    const tell =
      l.state === 'outgoing'
        ? postJson(l.ip, l.port, '/cancel', { from: from(), pub: l.myPub }, 2500)
        : l.state === 'incoming'
          ? signedPost(l.ip, l.port, '/decline', {}, signer(l, true), 2500)
          : signedPost(l.ip, l.port, '/disconnect', {}, signer(l), 2500)
    await tell.catch(() => {})
    return changed()
  }

  host.panels.handle('state.get', async () => JSON.parse(JSON.stringify(state())))
  host.panels.handle('peers.refresh', async () => {
    node.beacon(true)
    await new Promise((r) => setTimeout(r, 600))
    return changed()
  })
  host.panels.handle('peer.connect', async ({ peerId }) => connectTo(peerId))
  host.panels.handle('peer.connectAddress', async ({ address: raw }) => {
    const m = String(raw).trim().match(/^([^\s:/]+)(?::(\d{1,5}))?(?:\/([0-9a-f]{12}))?$/i)
    if (!m) throw new Error('Use an address like 192.168.1.20, 192.168.1.20:47820 or an invite code')
    const ip = m[1]
    const port = m[2] ? Number(m[2]) : PREFERRED_HTTP_PORT
    if (!isLocalNetwork(ip)) throw new Error('Only local network (LAN or Tailscale) addresses are allowed.')
    const res = await postJson(ip, port, '/hello', { from: from() }).catch((e) => {
      throw new Error(`No Knock Knock at ${ip}:${port} (${(e as Error).message})`)
    })
    const f = res.from as Record<string, unknown> | undefined
    if (!f || typeof f.id !== 'string') throw new Error('That address did not answer like Knock Knock.')
    if (f.id === selfId) throw new Error('That is this laptop.')
    if (links[f.id]) throw new Error(`You already have a connection with ${links[f.id].name}.`)
    sawPeer({ id: f.id, name: String(f.name ?? 'Colleague'), host: String(f.host ?? ''), ip, port: Number(f.port) || port, v: Number(f.v) || 0 })
    return connectTo(f.id, m[3]?.toLowerCase())
  })
  host.panels.handle('invite.create', async () => {
    if (!node.port || !lanAddresses().length) throw new Error('Connect to a network first.')
    invite = { token: randomBytes(6).toString('hex'), until: Date.now() + INVITE_MS, misses: 0 }
    return changed()
  })
  host.panels.handle('invite.cancel', async () => {
    invite = null
    return changed()
  })
  host.panels.handle('reminder.add', async (input) => {
    await extras.addReminder(input)
    return state()
  })
  host.panels.handle('reminder.remove', async ({ id }) => {
    await extras.removeReminder(id)
    return state()
  })
  host.panels.handle('watch.add', async (input) => {
    await extras.addWatch(input)
    return state()
  })
  host.panels.handle('watch.remove', async ({ id }) => {
    await extras.removeWatch(id)
    return state()
  })
  host.panels.handle('notify.set', async (input) => {
    await extras.setPrefs(input)
    return state()
  })

  // ---- Tailscale ---------------------------------------------------------------------------
  // Broadcast beacons don't cross Tailscale, so ask its CLI who is on the tailnet and say hello to
  // each of them directly. Answers are as unproven as a beacon: a linked colleague's address still
  // changes only through a signed /verify.
  const TS_SCAN_MS = 60000
  const TS_PING_MS = 6000
  const tailscaleHits = new Map<string, number>()
  function tailscaleCli(): string | null {
    const env = process.env.KNOCK_TAILSCALE_CLI
    if (env !== undefined) return env || null
    for (const p of ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/usr/bin/tailscale']) {
      if (existsSync(p)) return p
    }
    return null
  }
  function tailscalePeers(): Promise<string[]> {
    const cli = tailscaleCli()
    if (!cli) return Promise.resolve([])
    return new Promise((resolve) => {
      execFile(cli, ['status', '--json'], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (_err, out) => {
        try {
          const j = JSON.parse(String(out)) as { BackendState?: string; Self?: { TailscaleIPs?: string[] }; Peer?: Record<string, { Online?: boolean; TailscaleIPs?: string[] }> }
          if (j.BackendState && j.BackendState !== 'Running') return resolve([])
          const mine = new Set(j.Self?.TailscaleIPs ?? [])
          const ips = Object.values(j.Peer ?? {})
            .filter((p) => p && p.Online !== false)
            .map((p) => (p.TailscaleIPs ?? []).find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip) && isLocalNetwork(ip) && !mine.has(ip)))
            .filter((ip): ip is string => !!ip)
          resolve([...new Set(ips)].slice(0, 64))
        } catch {
          resolve([])
        }
      })
    })
  }
  async function helloTailscale(ip: string, port: number) {
    try {
      const res = await postJson(ip, port, '/hello', { from: from() }, 1500)
      const f = res.from as Record<string, unknown> | undefined
      if (!f || typeof f.id !== 'string' || !f.id || f.id.length > 64 || f.id === selfId) throw new Error('not knock knock')
      const p = Number(f.port) || port
      tailscaleHits.set(ip, p)
      // A linked colleague still answering at their linked address (the office LAN): keep using it, or
      // the link would swap between the two addresses on every verify.
      const link = links[f.id]
      const prev = peers.get(f.id)
      if (link && link.ip !== ip && prev && isOnline(prev) && prev.ip === link.ip) {
        if (viaTailscale.delete(f.id)) changed()
        return
      }
      viaTailscale.add(f.id)
      sawPeer({ id: f.id, name: String(f.name ?? 'Colleague').slice(0, 80), host: String(f.host ?? '').slice(0, 80), ip, port: p, v: Number(f.v) || 0 })
    } catch {
      tailscaleHits.delete(ip)
    }
  }
  function startTailscale() {
    if (!tailscaleCli()) return
    const port = Number(process.env.KNOCK_TAILSCALE_PORT) || PREFERRED_HTTP_PORT
    const scan = async () => {
      for (const ip of await tailscalePeers()) if (!tailscaleHits.has(ip)) void helloTailscale(ip, port)
    }
    void scan()
    const a = setInterval(() => void scan(), TS_SCAN_MS)
    const b = setInterval(() => {
      for (const [ip, p] of tailscaleHits) void helloTailscale(ip, p)
    }, TS_PING_MS)
    cleanups.add(() => {
      clearInterval(a)
      clearInterval(b)
    })
  }
  host.panels.handle('link.accept', async ({ peerId }) => accept(peerId))
  host.panels.handle('link.decline', async ({ peerId }) => dropLink(peerId))
  host.panels.handle('link.disconnect', async ({ peerId }) => dropLink(peerId))
  host.panels.handle('notice.dismiss', async () => {
    notice = null
    await host.storage.delete('notice')
    return changed()
  })
  host.panels.handle('chat.get', async ({ peerId }) => readChat(peerId))
  host.panels.handle('chat.view', async ({ peerId }) => {
    viewing = peerId
    return { ok: true as const }
  })
  host.panels.handle('chat.read', async ({ peerId }) => {
    const l = links[peerId]
    if (l && l.unread) {
      l.unread = 0
      await saveLinks()
    }
    if (l?.state === 'connected') {
      const list = await readChat(peerId)
      const fresh = list.filter((m) => m.from === 'them' && !m.seen)
      if (fresh.length) {
        for (const m of fresh) m.seen = true
        await writeChat(peerId, list)
        if ((l.pv ?? 0) >= V5) void sendOrQueue(peerId, '/read', { ids: fresh.map((m) => m.id) }).catch(() => {})
      }
    }
    return changed()
  })
  async function sendSigned(l: StoredLink, path: string, body: Record<string, unknown>, timeoutMs?: number) {
    try {
      return await signedPost(l.ip, l.port, path, body, signer(l), timeoutMs)
    } catch (e) {
      if (isNetwork(e)) {
        throw Object.assign(new Error(`Not delivered: ${l.name} is not reachable right now (${(e as Error).message})`), { network: true })
      }
      // Only a refusal signed with the link key may end the connection.
      if (e instanceof PeerError && e.signed && e.message === 'not_connected') {
        delete links[l.peerId]
        await saveLinks()
        changed()
        throw new Error('They are no longer connected. Press Knock to ask again.')
      }
      if (e instanceof PeerError && e.message === 'unknown_path') throw new Error(`${l.name} needs a newer Knock Knock for this.`)
      throw new Error(`Not delivered: ${(e as Error).message}`)
    }
  }

  host.panels.handle('chat.send', async ({ peerId, text, language, replyTo }) => (await sendChat(peerId, text, language, replyTo)).chat)

  /** The panel's send and the agents' knock_message share this path. */
  async function sendChat(peerId: string, text: unknown, language?: unknown, replyTo?: unknown) {
    const l = links[peerId]
    if (!l || l.state !== 'connected') throw new Error('Not connected to that colleague.')
    const lang = typeof language === 'string' ? language.replace(/[^\w+#.-]/g, '').slice(0, 20) : ''
    // Code keeps its indentation; plain messages are trimmed.
    const clean = (lang ? String(text).replace(/^\s*\n/, '').trimEnd() : String(text).trim()).slice(0, MAX_TEXT)
    if (!clean.trim()) return { chat: await readChat(peerId), how: null }
    const message: ChatMessage = { id: randomUUID(), from: 'me', text: clean, at: Date.now() }
    if (lang) message.code = { language: lang }
    if (replyTo) {
      const quoted = (await readChat(peerId)).find((x) => x.id === replyTo)
      if (quoted) message.replyTo = { id: quoted.id, text: preview(quoted).text, from: quoted.from }
    }
    const how = await sendOrQueue(
      peerId,
      '/message',
      { message: { id: message.id, text: clean, ...(lang ? { code: { language: lang } } : {}), ...(message.replyTo ? { replyTo: message.replyTo.id } : {}) } },
      { chatId: message.id }
    )
    message.status = how === 'queued' ? 'queued' : 'sent'
    return { chat: await appendChat(peerId, message), how }
  }

  host.panels.handle('chat.edit', async ({ peerId, id, text }) => {
    const l = links[peerId]
    if (!l || l.state !== 'connected') throw new Error('Not connected to that colleague.')
    if ((l.pv ?? 0) < V5) throw new Error(`${l.name} needs Knock Knock 0.5 to see edits.`)
    const clean = String(text).trim().slice(0, MAX_TEXT)
    if (!clean) throw new Error('Empty message. Delete it instead.')
    const m = (await readChat(peerId)).find((x) => x.id === id)
    if (!m || m.from !== 'me' || m.deleted || m.file) throw new Error('You can only edit your own messages.')
    if (m.status !== 'queued') await sendOrQueue(peerId, '/edit', { id, text: clean })
    else await outboxEditQueued(peerId, id, clean)
    return (await updateChat(peerId, id, (x) => {
      x.text = clean
      x.edited = Date.now()
    })) ?? readChat(peerId)
  })

  host.panels.handle('chat.delete', async ({ peerId, id }) => {
    const l = links[peerId]
    if (!l || l.state !== 'connected') throw new Error('Not connected to that colleague.')
    if ((l.pv ?? 0) < V5) throw new Error(`${l.name} needs Knock Knock 0.5 to see deletes.`)
    const m = (await readChat(peerId)).find((x) => x.id === id)
    if (!m || m.from !== 'me') throw new Error('You can only delete your own messages.')
    await sendOrQueue(peerId, '/delete', { id })
    return (await updateChat(peerId, id, (x) => {
      x.deleted = true
      x.text = ''
      delete x.code
      delete x.reactions
    })) ?? readChat(peerId)
  })

  /** A queued message edited before it went out: change what will be sent. */
  async function outboxEditQueued(peerId: string, id: string, text: string) {
    await sendOrQueue(peerId, '/edit', { id, text })
  }

  host.panels.handle('react', async ({ peerId, id, threadId, emoji }) => {
    const l = links[peerId]
    if (!l || l.state !== 'connected') throw new Error('Not connected to that colleague.')
    if (!REACTIONS.includes(emoji)) throw new Error('Unknown reaction.')
    if ((l.pv ?? 0) < V5) throw new Error(`${l.name} needs Knock Knock 0.5 to see reactions.`)
    let on: boolean | null = null
    if (threadId) on = await handoffs.react(threadId, peerId, 'me', emoji)
    else if (id) {
      await updateChat(peerId, id, (m) => {
        const r: Reactions = { ...(m.reactions ?? {}) }
        const list = r[emoji] ?? []
        on = !list.includes('me')
        r[emoji] = on ? [...list, 'me'] : list.filter((x) => x !== 'me')
        if (!r[emoji].length) delete r[emoji]
        m.reactions = r
      })
    }
    if (on === null) throw new Error('That message is gone.')
    await sendOrQueue(peerId, '/react', { ...(threadId ? { threadId } : { id }), emoji, on })
    return { ok: true as const }
  })

  host.panels.handle('search', async ({ q }) => plain(await archive.search(String(q ?? ''))))
  host.panels.handle('export', async ({ peerId, threadId, roomId }) => {
    const path = threadId ? await archive.exportThread(threadId) : roomId ? await archive.exportRoom(roomId) : peerId ? await archive.exportChat(peerId) : null
    if (!path) throw new Error('Nothing to export.')
    await reveal(path).catch(() => {})
    return { path }
  })
  host.panels.handle('status.set', async (input) => {
    await presence.set(input ?? {})
    return plain(changed())
  })
  host.panels.handle('digest.get', async () => {
    await archive.refreshDigest()
    return plain(changed())
  })
  host.panels.handle('digest.dismiss', async () => {
    await archive.dismissDigest()
    return plain(changed())
  })
  host.panels.handle('room.create', async ({ name, peerIds }) => {
    await rooms.create(name, peerIds)
    return plain(changed())
  })
  host.panels.handle('room.read', async ({ roomId }) => {
    await rooms.read(roomId)
    return plain(changed())
  })
  host.panels.handle('room.leave', async ({ roomId }) => {
    await rooms.leave(roomId)
    return plain(changed())
  })

  host.panels.handle('chat.sendFile', async ({ peerId, path }) => {
    const l = links[peerId]
    if (!l || l.state !== 'connected') throw new Error('Not connected to that colleague.')
    if ((l.pv ?? 0) < SEAL_PROTOCOL) throw new Error(`${l.name} needs Knock Knock 0.4 or later to receive files.`)
    const paths = String(path).split('\n').map((p) => p.trim()).filter(Boolean)
    if (!paths.length) throw new Error('Enter the path of a file, like ~/Desktop/report.pdf')
    const { wire, refs } = await readForSend(paths)
    let list = await readChat(peerId)
    for (let i = 0; i < wire.length; i++) {
      const message: ChatMessage = { id: randomUUID(), from: 'me', text: refs[i].name, at: Date.now(), file: refs[i] }
      await sendSigned(l, '/file', { message: { id: message.id, file: wire[i] } }, 60000)
      list = await appendChat(peerId, message)
      void handoffs.record({ peerId, event: 'file_sent', title: refs[i].name, detail: formatSize(refs[i].size) })
    }
    return list
  })

  host.panels.handle('file.reveal', async ({ path }) => {
    await reveal(String(path))
    return { ok: true as const }
  })

  node.handleSigned('/file', async (body, f) => {
    const l = connectedOnly(f)
    if (!f.sealed) throw new Error('must_encrypt')
    const m = body.message as Record<string, unknown> | undefined
    if (!m || typeof m.id !== 'string') throw new Error('bad_message')
    const ref = await saveIncoming([l.name], checkWire(m.file))
    const message: ChatMessage = { id: m.id.slice(0, 64), from: 'them', text: ref.name, at: Date.now(), file: ref }
    await appendChat(f.peerId, message)
    if (viewing !== f.peerId) {
      l.unread += 1
      await saveLinks()
      notify(l.name, `Sent a file: ${ref.name}`)
    }
    void handoffs.record({ peerId: f.peerId, event: 'file_received', title: ref.name, detail: formatSize(ref.size) })
    changed()
    return { ok: true }
  })

  host.commands.register('knock-knock.status', () => {
    const s = state()
    const nearby = s.peers.filter((p) => p.online)
    const lines = [
      `You are "${s.me.name}" on ${s.me.ips.join(', ') || 'no network'}:${s.me.port ?? '-'}`,
      nearby.length ? `Nearby: ${nearby.map((p) => p.name).join(', ')}` : 'Nobody else seen on this network yet.',
      'Run /knock:peers to see who is nearby and connect.'
    ]
    return lines.join('\n')
  })

  // ---- start ----------------------------------------------------------------------------
  void (async () => {
    const storedId = await host.storage.get('selfId')
    selfId = typeof storedId === 'string' && storedId ? storedId : randomUUID()
    if (selfId !== storedId) await host.storage.set('selfId', selfId)
    const storedLinks = await host.storage.get('links')
    const loaded = storedLinks && typeof storedLinks === 'object' ? (storedLinks as unknown as Record<string, StoredLink>) : {}
    // Connections from before 0.3 used a shared token sent in every request: drop them.
    const old = Object.values(loaded).filter((l) => l.v !== 2)
    links = Object.fromEntries(Object.entries(loaded).filter(([, l]) => l.v === 2))
    for (const id of Object.keys(links)) {
      const list = await readChat(id)
      if (list.length) lastLine.set(id, preview(list[list.length - 1]))
    }
    const storedNotice = await host.storage.get('notice')
    notice = typeof storedNotice === 'string' ? storedNotice : null
    if (old.length) {
      notice = `Knock Knock now protects connections with keys. Knock on ${old.map((l) => l.name).join(', ')} again (they need 0.3 too).`
      await host.storage.set('notice', notice)
      await saveLinks()
    }
    const n = await host.settings.get('displayName').catch(() => undefined)
    displayName = typeof n === 'string' ? n.trim() : ''
    host.settings.onDidChange(async ({ key }) => {
      if (key !== 'displayName') return
      const v = await host.settings.get('displayName')
      displayName = typeof v === 'string' ? v.trim() : ''
      node.beacon(false)
      changed()
    })
    try {
      await node.start()
    } catch (e) {
      log(`start failed: ${(e as Error).message}`)
    }
    await outbox.load().catch(() => {})
    await rooms.start().catch((e) => log(`rooms failed: ${(e as Error).message}`))
    await handoffs.start().catch((e) => log(`handoffs failed: ${(e as Error).message}`))
    await presence.start().catch((e) => log(`presence failed: ${(e as Error).message}`))
    await archive.start().catch((e) => log(`archive failed: ${(e as Error).message}`))
    await extras.start().catch((e) => log(`extras failed: ${(e as Error).message}`))
    startTailscale()
    changed()
    const retry = setInterval(() => {
      for (const peerId of outbox.peers()) if (links[peerId]?.state === 'connected') void flushOutbox(peerId)
    }, OUTBOX_RETRY_MS)
    cleanups.add(() => clearInterval(retry))
    // Tell connected peers where we are now (the port may have changed). The request is signed,
    // so this is the proof they need to update our address; a beacon alone never is.
    for (const l of Object.values(links)) {
      if (l.state !== 'connected' || !node.port) continue
      void signedPost(l.ip, l.port, '/verify', { hello: true, v: PROTOCOL }, signer(l), 3000)
        .then((res) => {
          if (res.id !== l.peerId) return
          raiseProtocol(l.peerId, res.v)
          proven(l.peerId, l.ip, l.port, typeof res.name === 'string' ? res.name.slice(0, 80) : undefined)
          void flushOutbox(l.peerId)
          void presence.sendTo(l.peerId)
        })
        .catch(() => {})
    }
    // Keep connected colleagues online even when broadcasts don't get through (see KEEPALIVE_MS).
    const pinging = new Set<string>()
    const keepalive = setInterval(() => {
      if (!node.port) return
      for (const l of Object.values(links)) {
        if (l.state !== 'connected' || !l.key || pinging.has(l.peerId)) continue
        const p = peers.get(l.peerId)
        // Heard from them lately (beacon or signed traffic): no need to ask.
        if (p && Date.now() - p.lastSeen < KEEPALIVE_MS) continue
        pinging.add(l.peerId)
        void signedPost(l.ip, l.port, '/verify', { ping: true, v: PROTOCOL }, signer(l), 3000)
          .then((res) => {
            if (res.id !== l.peerId) return
            raiseProtocol(l.peerId, res.v)
            proven(l.peerId, l.ip, l.port, typeof res.name === 'string' ? res.name.slice(0, 80) : undefined)
          })
          .catch(() => {})
          .finally(() => pinging.delete(l.peerId))
      }
    }, KEEPALIVE_MS)
    cleanups.add(() => clearInterval(keepalive))
    // Mark peers offline when neither beacons nor signed traffic have been seen for PEER_TTL_MS.
    const sweep = setInterval(() => {
      let dirty = false
      for (const p of peers.values()) {
        if (p.online && !isOnline(p)) {
          p.online = false
          dirty = true
        }
      }
      if (dirty) changed()
    }, 2000)
    cleanups.add(() => clearInterval(sweep))
    cleanups.add(() => {
      for (const p of pending.values()) clearTimeout(p.timer)
      pending.clear()
    })
  })()
}

export async function deactivate(): Promise<void> {
  const all = [...cleanups]
  cleanups.clear()
  await Promise.all(all.map((fn) => fn()))
}
