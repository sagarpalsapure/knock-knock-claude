// The outbox: messages for a colleague who is offline wait here (in storage, so a restart keeps
// them) and go out in order as soon as a signed request or answer proves they are back.
import { randomUUID } from 'node:crypto'
import type { HostApi } from './host-api'
import type { OutRef } from './ctx'

export type OutItem = { id: string; peerId: string; path: string; body: Record<string, unknown>; at: number; ref?: OutRef }

const MAX_ITEMS = 500
const MAX_AGE_MS = 7 * 24 * 3600 * 1000

export class Outbox {
  private items: OutItem[] = []
  private busy = new Set<string>()
  private host: HostApi
  private trySend: (it: OutItem) => Promise<void>
  private isNetwork: (e: unknown) => boolean
  private onResult: (it: OutItem, err: Error | null) => void

  constructor(o: {
    host: HostApi
    trySend: (it: OutItem) => Promise<void>
    /** A failure worth retrying later (no answer), as opposed to a refusal. */
    isNetwork: (e: unknown) => boolean
    onResult: (it: OutItem, err: Error | null) => void
  }) {
    this.host = o.host
    this.trySend = o.trySend
    this.isNetwork = o.isNetwork
    this.onResult = o.onResult
  }

  async load() {
    const v = await this.host.storage.get('outbox')
    this.items = Array.isArray(v) ? (v as unknown as OutItem[]) : []
  }
  private save() {
    return this.host.storage.set('outbox', JSON.parse(JSON.stringify(this.items)) as never)
  }
  count(peerId: string) {
    return this.items.filter((i) => i.peerId === peerId).length
  }
  peers() {
    return [...new Set(this.items.map((i) => i.peerId))]
  }
  async add(peerId: string, path: string, body: Record<string, unknown>, ref?: OutRef) {
    this.items.push({ id: randomUUID(), peerId, path, body, at: Date.now(), ...(ref ? { ref } : {}) })
    if (this.items.length > MAX_ITEMS) {
      for (const dropped of this.items.splice(0, this.items.length - MAX_ITEMS)) this.onResult(dropped, new Error('outbox full'))
    }
    await this.save()
  }
  async drop(peerId: string) {
    const gone = this.items.filter((i) => i.peerId === peerId)
    if (!gone.length) return
    this.items = this.items.filter((i) => i.peerId !== peerId)
    await this.save()
    for (const it of gone) this.onResult(it, new Error('disconnected'))
  }
  /** Sends what waits for this colleague, in order; stops at the first one that gets no answer. */
  async flush(peerId: string): Promise<number> {
    if (this.busy.has(peerId)) return 0
    this.busy.add(peerId)
    let sent = 0
    try {
      for (;;) {
        const it = this.items.find((i) => i.peerId === peerId)
        if (!it) break
        if (Date.now() - it.at > MAX_AGE_MS) {
          this.items = this.items.filter((i) => i !== it)
          await this.save()
          this.onResult(it, new Error('expired after 7 days'))
          continue
        }
        try {
          await this.trySend(it)
        } catch (e) {
          if (this.isNetwork(e)) break
          this.items = this.items.filter((i) => i !== it)
          await this.save()
          this.onResult(it, e as Error)
          continue
        }
        this.items = this.items.filter((i) => i !== it)
        await this.save()
        sent++
        this.onResult(it, null)
      }
    } finally {
      this.busy.delete(peerId)
    }
    return sent
  }
}
