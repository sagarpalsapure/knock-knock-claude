// LAN discovery and messaging, plain Node with no host calls, so it can be tested on its own and
// reused by tools/fake-peer.mjs.
//
// Discovery: every BEACON_MS each node broadcasts a small JSON beacon on UDP DISCOVERY_PORT
// (to 255.255.255.255 and to each interface's directed broadcast address). A node that
// hears a new peer answers it straight away, so two laptops find each other in about a second.
// Messaging: each node runs a tiny HTTP server; the beacon carries its port. Every call is a
// JSON POST, accepted only from private, link-local, loopback or Tailscale addresses.
// Beacons and /hello are unauthenticated hints: they may introduce a new peer, but only signed
// requests (src/secure.ts) can act for, or change anything about, a linked peer.
import { createSocket, type Socket } from 'node:dgram'
import { createServer, request, type IncomingMessage, type Server } from 'node:http'
import { networkInterfaces } from 'node:os'
import { newNonce, parseSigned, requestAad, responseAad, seal, signRequest, signResponse, unseal, verifyResponse, type ParsedSigned } from './secure'

export const APP = 'knock-knock'
/** 2: link keys and signed requests (v0.3). 3: sealed (encrypted) bodies (v0.4). 4: reactions, receipts, edits, presence, rooms, diffs (v0.5). */
export const PROTOCOL = 4
/** Peers below this can't be knocked. */
export const MIN_PROTOCOL = 2
/** Peers at or above this get encrypted bodies. */
export const SEAL_PROTOCOL = 3
export const DISCOVERY_PORT = 47821
export const PREFERRED_HTTP_PORT = 47820
export const BEACON_MS = 3000
export const PEER_TTL_MS = 10000
const MAX_BODY = 64 * 1024
/** Paths that carry files. Only signed requests reach their handlers, but the body is read first. */
const BIG_BODY = 20 * 1024 * 1024
const BIG_PATHS = new Set(['/file', '/handoff'])

export type Beacon = {
  app: typeof APP
  v: number
  id: string
  name: string
  host: string
  port: number
  /** True when the sender wants an immediate beacon back. */
  ask?: boolean
}

export type Identity = { id: string; name: string; host: string }

export type PeerSeen = { id: string; name: string; host: string; ip: string; port: number; v?: number }

export type Handler = (body: Record<string, unknown>, from: { ip: string }) => Promise<unknown>

/** A verified request: who signed it, from where, and the key that checked it. */
export type SignedFrom = { peerId: string; ip: string; port: number; name: string; pub: string | null; sealed: boolean }
export type SignedHandler = (body: Record<string, unknown>, from: SignedFrom) => Promise<unknown>
/** Returns the link key for a signed request, or null to refuse it (unknown peer, bad signature, replay). */
export type Authenticator = (req: { method: string; path: string; ip: string; signed: ParsedSigned; raw: string }) => string | null

/** An unsigned handler's answer that must still be signed (finishing a crossing knock). */
export class SignedReply {
  body: unknown
  key: string
  nonce: string
  constructor(body: unknown, key: string, nonce: string) {
    this.body = body
    this.key = key
    this.nonce = nonce
  }
}

/** A failed call. `signed` is true only when the peer's refusal carried a valid signature. */
export class PeerError extends Error {
  status: number
  signed: boolean
  constructor(message: string, status: number, signed: boolean) {
    super(message)
    this.status = status
    this.signed = signed
  }
}

export function normaliseIp(ip: string | undefined): string {
  if (!ip) return ''
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip
}

/** Private, link-local, loopback, CGNAT/Tailscale and IPv6 ULA/link-local addresses. */
export function isLocalNetwork(rawIp: string | undefined): boolean {
  const ip = normaliseIp(rawIp)
  if (ip === '::1') return true
  const lower = ip.toLowerCase()
  if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = parts
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  )
}

/** This machine's IPv4 LAN addresses with their directed broadcast addresses. */
export function lanAddresses(): { ip: string; broadcast: string }[] {
  const out: { ip: string; broadcast: string }[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const nic of list ?? []) {
      if (nic.family !== 'IPv4' || nic.internal) continue
      const ip = nic.address.split('.').map(Number)
      const mask = nic.netmask.split('.').map(Number)
      const broadcast = ip.map((octet, i) => (octet | (~mask[i] & 255)) & 255).join('.')
      out.push({ ip: nic.address, broadcast })
    }
  }
  return out
}

export function parseBeacon(buf: Buffer): Beacon | null {
  if (buf.length > 2048) return null
  try {
    const b = JSON.parse(buf.toString('utf8'))
    if (
      b &&
      b.app === APP &&
      typeof b.id === 'string' &&
      b.id.length > 0 &&
      b.id.length <= 64 &&
      typeof b.name === 'string' &&
      typeof b.host === 'string' &&
      Number.isInteger(b.port) &&
      b.port > 0 &&
      b.port < 65536
    ) {
      return {
        app: APP,
        v: Number(b.v) || 0,
        id: b.id,
        name: b.name.slice(0, 80),
        host: b.host.slice(0, 80),
        port: b.port,
        ask: b.ask === true
      }
    }
  } catch {
    // not ours
  }
  return null
}

function readBody(req: IncomingMessage, limit = MAX_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) {
        reject(new Error('too_large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

type RawAnswer = { status: number; text: string; json: Record<string, unknown>; headers: Record<string, string | string[] | undefined> }

function post(ip: string, port: number, path: string, data: string, headers: Record<string, string>, timeoutMs: number): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const bytes = Buffer.from(data)
    const req = request(
      {
        host: ip,
        port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': bytes.length, ...headers },
        timeout: timeoutMs
      },
      (res) => {
        readBody(res)
          .then((text) => {
            let json: Record<string, unknown> = {}
            try {
              json = text ? JSON.parse(text) : {}
            } catch {
              // keep {}
            }
            resolve({ status: res.statusCode ?? 500, text, json, headers: res.headers })
          })
          .catch(reject)
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(bytes)
  })
}

/** POST JSON to a peer without signing (discovery and the knock itself). Rejects on non-2xx. */
export async function postJson(ip: string, port: number, path: string, body: unknown, timeoutMs = 5000): Promise<Record<string, unknown>> {
  const a = await post(ip, port, path, JSON.stringify(body), {}, timeoutMs)
  if (a.status >= 300) throw new PeerError(String(a.json.error ?? `HTTP ${a.status}`), a.status, false)
  return a.json
}

/** Like postJson, but also hands back the answer's signature header (for a crossing knock). */
export async function postJsonRaw(ip: string, port: number, path: string, body: unknown, timeoutMs = 5000): Promise<RawAnswer> {
  const a = await post(ip, port, path, JSON.stringify(body), {}, timeoutMs)
  if (a.status >= 300) throw new PeerError(String(a.json.error ?? `HTTP ${a.status}`), a.status, false)
  return a
}

export type Signer = { key: string; from: string; to: string; port: number; name: string; pub?: string; /** Encrypt the body (peer speaks protocol 3). */ seal?: boolean }

/** The address a signed request is bound to: the one the sender dialled. */
export const destOf = (ip: string, port: number) => `${normaliseIp(ip)}:${port}`

/**
 * POST JSON signed with a link key; the answer must be signed back with the same key and this
 * request's nonce, or the call fails. The key itself is never sent.
 */
export async function signedPost(
  ip: string,
  port: number,
  path: string,
  body: unknown,
  signer: Signer,
  timeoutMs = 5000
): Promise<Record<string, unknown>> {
  const nonce = newNonce()
  const plainText = JSON.stringify(body)
  const data = signer.seal ? JSON.stringify({ sealed: seal(signer.key, plainText, requestAad(path, nonce)) }) : plainText
  const { seal: _seal, ...signIn } = signer
  const headers = signRequest({ ...signIn, dest: destOf(ip, port), method: 'POST', path, body: data }, Date.now(), nonce)
  const a = await post(ip, port, path, data, headers as unknown as Record<string, string>, timeoutMs)
  const ok = verifyResponse(signer.key, path, nonce, a.status, a.text, a.headers['x-kk-sig'])
  let json = a.json
  if (ok && typeof json.sealed === 'string') {
    try {
      json = JSON.parse(unseal(signer.key, json.sealed, responseAad(path, nonce))) as Record<string, unknown>
    } catch {
      throw new PeerError('bad_response_seal', a.status, false)
    }
  }
  if (a.status >= 300) throw new PeerError(String(json.error ?? `HTTP ${a.status}`), a.status, ok)
  if (!ok) throw new PeerError('bad_response_signature', a.status, false)
  return json
}

export class LanNode {
  private udp: Socket | null = null
  private server: Server | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private handlers = new Map<string, Handler>()
  private signedHandlers = new Map<string, SignedHandler>()
  private auth: Authenticator = () => null
  port: number | null = null
  error: string | null = null

  private identity: () => Identity
  private onPeer: (peer: PeerSeen) => void
  private log: (msg: string) => void

  constructor(identity: () => Identity, onPeer: (peer: PeerSeen) => void, log: (msg: string) => void = () => {}) {
    this.identity = identity
    this.onPeer = onPeer
    this.log = log
  }

  handle(path: string, handler: Handler): void {
    this.handlers.set(path, handler)
  }

  /** A path that only answers requests signed with a link key; its answers are signed too. */
  handleSigned(path: string, handler: SignedHandler): void {
    this.signedHandlers.set(path, handler)
  }

  setAuthenticator(auth: Authenticator): void {
    this.auth = auth
  }

  async start(): Promise<void> {
    await this.startHttp()
    // Tests only: behave like a Wi-Fi network that drops broadcasts (no discovery at all).
    if (process.env.KNOCK_NO_BEACONS === '1') return
    await this.startUdp()
    this.beacon(true)
    this.timer = setInterval(() => this.beacon(false), BEACON_MS)
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.udp?.close()
    this.udp = null
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()))
    this.server = null
  }

  private startHttp(): Promise<void> {
    const server = createServer(async (req, res) => {
      let signKey: string | null = null
      let signNonce = ''
      let sealReply = false
      const path = (req.url ?? '').split('?')[0]
      const send = (status: number, body: unknown) => {
        const plainText = JSON.stringify(body)
        // Answer an encrypted request encrypted, refusals included.
        const text = sealReply && signKey ? JSON.stringify({ sealed: seal(signKey, plainText, responseAad(path, signNonce)) }) : plainText
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (signKey) headers['x-kk-sig'] = signResponse(signKey, path, signNonce, status, text)
        res.writeHead(status, headers)
        res.end(text)
      }
      const ip = normaliseIp(req.socket.remoteAddress)
      if (!isLocalNetwork(ip)) return send(403, { error: 'not_local_network' })
      if (req.method !== 'POST') return send(405, { error: 'post_only' })
      const handler = this.handlers.get(path)
      const signedHandler = this.signedHandlers.get(path)
      if (!handler && !signedHandler) return send(404, { error: 'unknown_path' })
      try {
        const text = await readBody(req, BIG_PATHS.has(path) ? BIG_BODY : MAX_BODY)
        let signedFrom: SignedFrom | null = null
        if (signedHandler) {
          const parsed = parseSigned(req.headers)
          // Signed for this laptop at this address, not relayed from somewhere else.
          if (parsed && parsed.dest !== destOf(req.socket.localAddress ?? '', this.port ?? 0)) {
            return send(401, { error: 'wrong_destination' })
          }
          const key = parsed ? this.auth({ method: 'POST', path, ip, signed: parsed, raw: text }) : null
          if (!parsed || !key) return send(401, { error: 'bad_signature' })
          signKey = key
          signNonce = parsed.nonce
          signedFrom = { peerId: parsed.from, ip, port: parsed.port, name: parsed.name, pub: parsed.pub, sealed: false }
        }
        let body = text ? JSON.parse(text) : {}
        if (!body || typeof body !== 'object') return send(400, { error: 'bad_json' })
        if (signedFrom && signKey && typeof body.sealed === 'string') {
          try {
            body = JSON.parse(unseal(signKey, body.sealed, requestAad(path, signNonce)))
          } catch {
            return send(400, { error: 'bad_seal' })
          }
          if (!body || typeof body !== 'object') return send(400, { error: 'bad_json' })
          signedFrom.sealed = true
          sealReply = true
        }
        const out = signedHandler ? await signedHandler(body, signedFrom!) : await handler!(body, { ip })
        if (out instanceof SignedReply) {
          signKey = out.key
          signNonce = out.nonce
          return send(200, out.body ?? { ok: true })
        }
        send(200, out ?? { ok: true })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        send(msg === 'too_large' ? 413 : msg.startsWith('Unexpected') ? 400 : 409, { error: msg })
      }
    })
    this.server = server
    const listen = (port: number) =>
      new Promise<number>((resolve, reject) => {
        const onError = (e: Error) => reject(e)
        server.once('error', onError)
        server.listen(port, '0.0.0.0', () => {
          server.off('error', onError)
          const addr = server.address()
          resolve(typeof addr === 'object' && addr ? addr.port : port)
        })
      })
    return listen(PREFERRED_HTTP_PORT)
      .catch(() => listen(0))
      .then((port) => {
        this.port = port
        this.log(`http listening on ${port}`)
      })
      .catch((e) => {
        this.error = `Could not open the message port: ${e.message}`
        throw e
      })
  }

  private startUdp(): Promise<void> {
    return new Promise((resolve) => {
      const udp = createSocket({ type: 'udp4', reuseAddr: true })
      this.udp = udp
      udp.on('error', (e) => {
        this.error = `Discovery port ${DISCOVERY_PORT} failed: ${e.message}`
        this.log(this.error)
        resolve()
      })
      udp.on('message', (buf, rinfo) => {
        const b = parseBeacon(buf)
        if (!b || b.id === this.identity().id) return
        if (!isLocalNetwork(rinfo.address)) return
        this.onPeer({ id: b.id, name: b.name, host: b.host, ip: normaliseIp(rinfo.address), port: b.port, v: b.v })
        if (b.ask) this.sendBeacon(rinfo.address, false)
      })
      udp.bind(DISCOVERY_PORT, () => {
        try {
          udp.setBroadcast(true)
        } catch (e) {
          this.log(`setBroadcast failed: ${String(e)}`)
        }
        resolve()
      })
    })
  }

  private beaconBytes(ask: boolean): Buffer | null {
    if (!this.port) return null
    const me = this.identity()
    const b: Beacon = { app: APP, v: PROTOCOL, id: me.id, name: me.name, host: me.host, port: this.port }
    if (ask) b.ask = true
    return Buffer.from(JSON.stringify(b))
  }

  private sendBeacon(address: string, ask: boolean): void {
    const bytes = this.beaconBytes(ask)
    if (!bytes || !this.udp) return
    this.udp.send(bytes, DISCOVERY_PORT, address, () => {})
  }

  /** Broadcast our beacon; `ask` asks everyone to answer at once (used on start and refresh). */
  beacon(ask: boolean): void {
    // 127.0.0.1 lets two daemons on one machine (or tests) find each other; macOS does not
    // deliver a host's own broadcasts back to it.
    const targets = new Set(['255.255.255.255', '127.0.0.1', ...lanAddresses().map((a) => a.broadcast)])
    for (const t of targets) this.sendBeacon(t, ask)
  }
}
