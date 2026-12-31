// What the worker gives each feature module: signed calls to connected colleagues and a few hooks.
import type { HostApi } from './host-api'

export type Colleague = { peerId: string; name: string; online: boolean; pv: number }

export type PeerCtx = {
  host: HostApi
  /** Connected colleagues only. */
  connected: () => Colleague[]
  /** Signed request to a connected colleague; throws on any failure. */
  send: (peerId: string, path: string, body: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>
  /** Like send, but a colleague who is offline gets it from the outbox once they are back. */
  sendOrQueue: (peerId: string, path: string, body: Record<string, unknown>, ref?: OutRef) => Promise<'sent' | 'queued'>
  /** Register a path that only accepts requests signed by a connected colleague. */
  handleSigned: (path: string, fn: (body: Record<string, unknown>, peerId: string) => Promise<unknown>) => void
  peerName: (peerId: string) => string
  /** Their protocol: 3 encrypted (0.4), 4 for 0.5 features. */
  pv: (peerId: string) => number
  me: () => { name: string }
  /** `important`: still shown when the person only wants handoffs, knocks, mentions and reminders. */
  notify: (title: string, body?: string, cat?: 'message' | 'important') => void
  log: (m: string) => void
  changed: () => void
}

/** What an outbox entry belongs to, so its sender can be told when it went out. */
export type OutRef = { chatId?: string; threadId?: string; roomId?: string }

/** 0.5 features need the colleague on 0.5 too. */
export const V5 = 4

/** Storage and events hold plain JSON only: drop undefined fields. */
export const plain = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T
