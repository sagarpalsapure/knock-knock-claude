// Link keys and request signing.
//
// A knock is an X25519 key exchange: the knocker sends its public key, the other side answers
// with its own once the person accepts, and both derive the same 32-byte link key. The key is
// never sent. Every later request is signed with it (HMAC-SHA256 over method, path, both ids,
// the address it was sent to, the sender's port and name, a timestamp, a one-time nonce and the
// body), so it can't be replayed or relayed to another address. Every answer to
// a signed request is signed back, bound to that request's nonce.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual
} from 'node:crypto'

export const SIG_VERSION = 'KK2'
/** Requests older or newer than this are refused (laptop clocks may differ a little). */
export const MAX_SKEW_MS = 5 * 60 * 1000

export type KeyPair = { pub: string; priv: string }

export function newKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return {
    pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    priv: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')
  }
}

export function isPublicKey(pub: unknown): pub is string {
  if (typeof pub !== 'string' || pub.length > 200) return false
  try {
    return createPublicKey({ key: Buffer.from(pub, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'x25519'
  } catch {
    return false
  }
}

/** Both sides get the same key: ids and public keys are sorted before mixing. */
export function deriveLinkKey(priv: string, theirPub: string, idA: string, idB: string, myPub: string): string {
  const shared = diffieHellman({
    privateKey: createPrivateKey({ key: Buffer.from(priv, 'base64'), format: 'der', type: 'pkcs8' }),
    publicKey: createPublicKey({ key: Buffer.from(theirPub, 'base64'), format: 'der', type: 'spki' })
  })
  const info = [[idA, idB].sort().join('|'), [myPub, theirPub].sort().join('|')].join('#')
  return Buffer.from(hkdfSync('sha256', shared, Buffer.from('knock-knock link v2'), Buffer.from(info), 32)).toString('hex')
}

/** Six digits both people can compare to be sure nobody sat in the middle of the knock. */
export function pairingCode(key: string): string {
  const n = createHash('sha256').update(`code:${key}`).digest().readUInt32BE(0) % 1_000_000
  const s = String(n).padStart(6, '0')
  return `${s.slice(0, 3)} ${s.slice(3)}`
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

export type SignedHeaders = {
  'x-kk-from': string
  'x-kk-to': string
  'x-kk-dest': string
  'x-kk-port': string
  'x-kk-name': string
  'x-kk-ts': string
  'x-kk-nonce': string
  'x-kk-pub'?: string
  'x-kk-sig': string
}

export type SignInput = {
  key: string
  method: string
  path: string
  from: string
  to: string
  /** "ip:port" the request is sent to; the receiver checks it is its own. */
  dest: string
  port: number
  name: string
  /** Sent while finishing a knock, so the other side can derive the key first. */
  pub?: string
  body: string
}

function requestString(i: Omit<SignInput, 'key'> & { ts: string; nonce: string }): string {
  return [SIG_VERSION, i.method, i.path, i.from, i.to, i.dest, String(i.port), encodeURIComponent(i.name), i.ts, i.nonce, i.pub ?? '', sha256(i.body)].join('\n')
}

const hmac = (key: string, s: string) => createHmac('sha256', Buffer.from(key, 'hex')).update(s).digest('hex')

function safeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !/^[0-9a-f]+$/.test(a)) return false
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
}

export const newNonce = () => randomBytes(16).toString('hex')

export function signRequest(i: SignInput, now = Date.now(), nonce = newNonce()): SignedHeaders {
  const ts = String(now)
  const headers: SignedHeaders = {
    'x-kk-from': i.from,
    'x-kk-to': i.to,
    'x-kk-dest': i.dest,
    'x-kk-port': String(i.port),
    'x-kk-name': encodeURIComponent(i.name),
    'x-kk-ts': ts,
    'x-kk-nonce': nonce,
    'x-kk-sig': hmac(i.key, requestString({ ...i, ts, nonce }))
  }
  if (i.pub) headers['x-kk-pub'] = i.pub
  return headers
}

export type ParsedSigned = {
  from: string
  to: string
  dest: string
  port: number
  name: string
  ts: number
  nonce: string
  pub: string | null
  sig: string
}

/** Reads the signing headers; null when any is missing or malformed. */
export function parseSigned(headers: Record<string, string | string[] | undefined>): ParsedSigned | null {
  const h = (k: string) => {
    const v = headers[k]
    return typeof v === 'string' ? v : undefined
  }
  const from = h('x-kk-from')
  const to = h('x-kk-to')
  const dest = h('x-kk-dest')
  const port = Number(h('x-kk-port'))
  const nameRaw = h('x-kk-name')
  const ts = Number(h('x-kk-ts'))
  const nonce = h('x-kk-nonce')
  const sig = h('x-kk-sig')
  if (!from || !to || !dest || dest.length > 80 || !nonce || !sig || nameRaw === undefined) return null
  if (from.length > 64 || to.length > 64 || !/^[0-9a-f]{32}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) return null
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !Number.isFinite(ts)) return null
  let name = ''
  try {
    name = decodeURIComponent(nameRaw).slice(0, 80)
  } catch {
    return null
  }
  return { from, to, dest, port, name, ts, nonce, pub: h('x-kk-pub') ?? null, sig }
}

export function verifyRequest(key: string, method: string, path: string, p: ParsedSigned, body: string): boolean {
  const expected = hmac(key, requestString({ method, path, from: p.from, to: p.to, dest: p.dest, port: p.port, name: p.name, pub: p.pub ?? undefined, body, ts: String(p.ts), nonce: p.nonce }))
  return safeEqualHex(p.sig, expected)
}

export function signResponse(key: string, path: string, nonce: string, status: number, body: string): string {
  return hmac(key, [`${SIG_VERSION}-RESP`, path, nonce, String(status), sha256(body)].join('\n'))
}

export function verifyResponse(key: string, path: string, nonce: string, status: number, body: string, sig: unknown): boolean {
  return typeof sig === 'string' && safeEqualHex(sig, signResponse(key, path, nonce, status, body))
}

/** Remembers nonces for the skew window so a captured request can't be sent again. */
export class NonceCache {
  private seen = new Map<string, number>()

  /** False when this nonce was already used (or the time is outside the window). */
  use(peerId: string, nonce: string, ts: number, now = Date.now()): boolean {
    if (Math.abs(now - ts) > MAX_SKEW_MS) return false
    for (const [k, exp] of this.seen) if (exp < now) this.seen.delete(k)
    const k = `${peerId}:${nonce}`
    if (this.seen.has(k)) return false
    if (this.seen.size > 20000) return false
    this.seen.set(k, now + MAX_SKEW_MS * 2)
    return true
  }
}

// ---- encryption (protocol 3) ----------------------------------------------------------------
// Bodies are sealed with AES-256-GCM under a key derived from the link key. The signature is
// made over the sealed body, so nothing can be read or changed on the way.

export function sealKey(linkKey: string): Buffer {
  return Buffer.from(hkdfSync('sha256', Buffer.from(linkKey, 'hex'), Buffer.from('knock-knock seal v1'), Buffer.from('body'), 32))
}

/** base64(iv | ciphertext | tag); `aad` binds it to one request or answer. */
export function seal(linkKey: string, plaintext: string, aad: string): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', sealKey(linkKey), iv)
  c.setAAD(Buffer.from(aad))
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()])
  return Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64')
}

/** Throws when the box was not sealed with this key and aad. */
export function unseal(linkKey: string, box: string, aad: string): string {
  const buf = Buffer.from(box, 'base64')
  if (buf.length < 28) throw new Error('bad_seal')
  const d = createDecipheriv('aes-256-gcm', sealKey(linkKey), buf.subarray(0, 12))
  d.setAAD(Buffer.from(aad))
  d.setAuthTag(buf.subarray(buf.length - 16))
  return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8')
}

export const requestAad = (path: string, nonce: string) => `KK3-REQ\n${path}\n${nonce}`
export const responseAad = (path: string, nonce: string) => `KK3-RESP\n${path}\n${nonce}`

/** What a knock carries instead of an invite token: an HMAC keyed by the token over that knock's
 *  own public key, nonce and sender id. The token never travels, and a swapped key fails. */
export const inviteProof = (token: string, pub: string, nonce: string, peerId: string): string =>
  createHmac('sha256', Buffer.from(token, 'hex')).update(`kk-invite|${pub}|${nonce}|${peerId}`).digest('hex')
