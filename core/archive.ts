// Search, Markdown export, the daily digest and auto-clean: all local, over what is already stored.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { HostApi } from './host-api'
import { inboxRoot, safeName } from './files'
import { isOverdue } from './protocol'

const DAY = 24 * 3600 * 1000

export type ArchiveSources = {
  host: HostApi
  peers: () => { peerId: string; name: string }[]
  readChat: (peerId: string) => Promise<ChatMessage[]>
  writeChat: (peerId: string, list: ChatMessage[]) => Promise<void>
  threads: () => HandoffThread[]
  readNotes: (peerId: string) => Promise<SharedNote[]>
  rooms: () => Room[]
  history: () => HistoryEvent[]
  unread: () => number
  pruneHandoffs: (cutoff: number) => Promise<void>
  pruneRooms: (cutoff: number) => Promise<void>
  notify: (title: string, body?: string, cat?: 'message' | 'important') => void
  focused: () => boolean
  changed: () => void
  log: (m: string) => void
}

const snippet = (text: string, q: string) => {
  const i = text.toLowerCase().indexOf(q)
  const start = Math.max(0, i - 40)
  return `${start > 0 ? '…' : ''}${text.slice(start, start + 160).replace(/\s+/g, ' ')}${text.length > start + 160 ? '…' : ''}`
}

const stamp = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 16)

export function setupArchive(src: ArchiveSources) {
  const { host } = src
  let digest: Digest | null = null
  let timer: ReturnType<typeof setInterval> | null = null

  async function search(raw: string): Promise<SearchHit[]> {
    const q = raw.trim().toLowerCase()
    if (q.length < 2) return []
    const hits: SearchHit[] = []
    for (const p of src.peers()) {
      for (const m of await src.readChat(p.peerId)) {
        if (!m.deleted && m.text.toLowerCase().includes(q)) hits.push({ type: 'chat', peerId: p.peerId, name: p.name, text: snippet(m.text, q), at: m.at })
      }
      for (const n of await src.readNotes(p.peerId)) {
        if (n.text.toLowerCase().includes(q)) hits.push({ type: 'note', peerId: p.peerId, name: p.name, text: snippet(n.text, q), at: n.at })
      }
    }
    for (const t of src.threads()) {
      const body = t.messages.find((m) => m.body.toLowerCase().includes(q))
      if (t.title.toLowerCase().includes(q) || body) {
        hits.push({ type: 'handoff', peerId: t.peerId, name: t.peerName, threadId: t.id, text: `${t.title}${body ? ` — ${snippet(body.body, q)}` : ''}`, at: body?.at ?? t.updatedAt })
      }
    }
    for (const r of src.rooms()) {
      for (const m of r.messages) {
        if (m.text.toLowerCase().includes(q)) hits.push({ type: 'room', peerId: null, name: `${r.name} · ${m.author}`, roomId: r.id, text: snippet(m.text, q), at: m.at })
      }
    }
    return hits.sort((a, b) => b.at - a.at).slice(0, 60)
  }

  // ---- export ---------------------------------------------------------------------------------
  function threadMd(t: HandoffThread, level = 2): string {
    const h = '#'.repeat(level)
    const lines = [`${h} ${t.kind}: ${t.title}`, '', `${t.direction === 'out' ? `You → ${t.peerName}` : `${t.peerName} → you`} · ${t.id} · ${t.status}${t.progress ? ` · ${t.progress}` : ''}`, '']
    for (const m of t.messages) {
      lines.push(`**${m.from === 'me' ? 'Your side' : `${t.peerName}'s agent`}** · ${stamp(m.at)}`, '', m.body, '')
      for (const f of m.files ?? []) lines.push(`- File: ${f.name}${f.path ? ` (${f.path})` : ''}`)
      if (m.diff) lines.push('```diff', m.diff.text, '```', '')
    }
    return lines.join('\n')
  }

  async function write(name: string, md: string): Promise<string> {
    const dir = join(inboxRoot(), 'exports')
    await mkdir(dir, { recursive: true })
    const path = join(dir, `${safeName(name)} ${new Date().toISOString().slice(0, 10)} ${Date.now().toString(36).slice(-4)}.md`)
    await writeFile(path, md, 'utf8')
    return path
  }

  async function exportChat(peerId: string): Promise<string> {
    const p = src.peers().find((x) => x.peerId === peerId)
    const name = p?.name ?? 'Colleague'
    const chat = await src.readChat(peerId)
    const threads = src.threads().filter((t) => t.peerId === peerId)
    const notes = await src.readNotes(peerId)
    const items = [
      ...chat.map((m) => ({ at: m.at, md: chatLine(m, name) })),
      ...threads.map((t) => ({ at: t.createdAt, md: `\n${threadMd(t, 3)}\n` }))
    ].sort((a, b) => a.at - b.at)
    const md = [
      `# Knock Knock · ${name}`,
      '',
      `Exported ${stamp(Date.now())}. ${chat.length} messages, ${threads.length} handoffs.`,
      '',
      '## Conversation',
      '',
      ...items.map((i) => i.md),
      ...(notes.length ? ['', '## Shared notes', '', ...notes.map((n) => `- ${stamp(n.at)} **${n.author === 'me' ? 'You' : n.authorName}**: ${n.text}`)] : [])
    ].join('\n')
    return write(`Chat with ${name}`, md)
  }

  function chatLine(m: ChatMessage, name: string): string {
    const who = m.from === 'me' ? 'You' : name
    if (m.deleted) return `- ${stamp(m.at)} **${who}**: _deleted_`
    const quote = m.replyTo ? `> ${m.replyTo.text.split('\n')[0]}\n  ` : ''
    if (m.code) return `- ${stamp(m.at)} **${who}**:\n\n\`\`\`${m.code.language}\n${m.text}\n\`\`\`\n`
    if (m.file) return `- ${stamp(m.at)} **${who}**: File: ${m.file.name}${m.file.path ? ` (${m.file.path})` : ''}`
    return `- ${stamp(m.at)} **${who}**: ${quote}${m.text.replace(/\n/g, '\n  ')}${m.edited ? ' _(edited)_' : ''}`
  }

  async function exportThread(threadId: string): Promise<string> {
    const t = src.threads().find((x) => x.id === threadId)
    if (!t) throw new Error('That handoff is gone.')
    return write(`Handoff ${t.title}`, `# Knock Knock handoff\n\n${threadMd(t)}`)
  }

  async function exportRoom(roomId: string): Promise<string> {
    const r = src.rooms().find((x) => x.id === roomId)
    if (!r) throw new Error('That room is gone.')
    const md = [`# ${r.name}`, '', `Room hub: ${r.hub === 'me' ? 'you' : r.hubName}. Members: ${r.members.map((m) => m.name).join(', ')}.`, '', ...r.messages.map((m) => `- ${stamp(m.at)} **${m.mine ? 'You' : m.author}**: ${m.text}`)].join('\n')
    return write(`Room ${r.name}`, md)
  }

  // ---- digest -------------------------------------------------------------------------------------
  function buildDigest(now = Date.now()): Digest {
    const since = now - DAY
    const recent = src.history().filter((h) => h.at >= since)
    const count = (k: HistoryEventKind[]) => recent.filter((h) => k.includes(h.event)).length
    const threads = src.threads()
    const waiting = threads.filter((t) => t.status === 'pending' && !(t.snoozedUntil && t.snoozedUntil > now))
    const snoozedDue = threads.filter((t) => t.snoozedUntil && t.snoozedUntil > now && t.snoozedUntil < now + DAY)
    const mineOpen = threads.filter((t) => t.direction === 'in' && t.kind === 'task' && t.status !== 'closed' && t.status !== 'declined' && t.progress !== 'done')
    const theirsDone = threads.filter((t) => t.direction === 'out' && t.progress === 'done' && t.updatedAt >= since)
    const theirsDoing = threads.filter((t) => t.direction === 'out' && t.progress === 'doing')
    const lines: string[] = []
    if (waiting.length) lines.push(`${waiting.length} handoff${waiting.length > 1 ? 's' : ''} waiting for you: ${waiting.slice(0, 3).map((t) => `"${t.title}" from ${t.peerName}`).join(', ')}${waiting.length > 3 ? '…' : ''}`)
    if (mineOpen.length) lines.push(`${mineOpen.length} task${mineOpen.length > 1 ? 's' : ''} on your board not done yet`)
    if (theirsDone.length) lines.push(`Done for you: ${theirsDone.map((t) => `"${t.title}" by ${t.peerName}`).join(', ')}`)
    if (theirsDoing.length) lines.push(`In progress for you: ${theirsDoing.map((t) => `"${t.title}" (${t.peerName})`).join(', ')}`)
    if (snoozedDue.length) lines.push(`${snoozedDue.length} snoozed handoff${snoozedDue.length > 1 ? 's' : ''} come back today`)
    const unread = src.unread()
    if (unread) lines.push(`${unread} unread message${unread > 1 ? 's' : ''}`)
    const sent = count(['sent'])
    const got = count(['received'])
    const files = count(['file_sent', 'file_received'])
    if (sent || got || files) lines.push(`Last 24 hours: ${sent} handoff${sent === 1 ? '' : 's'} sent, ${got} received, ${files} file${files === 1 ? '' : 's'} shared`)
    if (!lines.length) lines.push('All quiet: nothing waiting, nothing new in the last 24 hours.')
    return { at: now, lines, kind: 'morning' }
  }

  /** End of day: what you handed off and got today, what got done, and what is still open. */
  function buildEvening(now = Date.now()): Digest {
    const start = new Date(now)
    start.setHours(0, 0, 0, 0)
    const today = src.history().filter((h) => h.at >= start.getTime())
    const count = (k: HistoryEventKind[]) => today.filter((h) => k.includes(h.event)).length
    const threads = src.threads()
    const open = (t: HandoffThread) => t.status !== 'closed' && t.status !== 'declined' && t.status !== 'failed'
    const doneByMe = threads.filter((t) => t.direction === 'in' && t.progress === 'done' && t.updatedAt >= start.getTime())
    const doneForMe = threads.filter((t) => t.direction === 'out' && t.progress === 'done' && t.updatedAt >= start.getTime())
    const waitingOnThem = threads.filter((t) => t.direction === 'out' && open(t) && t.progress !== 'done' && (t.remote === 'waiting' || t.remote === 'delivered'))
    const waitingOnMe = threads.filter((t) => t.status === 'pending')
    const overdue = threads.filter((t) => isOverdue(t, now))
    const lines: string[] = []
    const sent = count(['sent'])
    const got = count(['received'])
    lines.push(sent || got ? `Today: ${sent} handoff${sent === 1 ? '' : 's'} sent, ${got} received` : 'Today: no handoffs sent or received')
    if (doneByMe.length) lines.push(`You finished: ${doneByMe.map((t) => `"${t.title}"`).join(', ')}`)
    if (doneForMe.length) lines.push(`Done for you: ${doneForMe.map((t) => `"${t.title}" by ${t.peerName}`).join(', ')}`)
    if (waitingOnThem.length) lines.push(`Still with others: ${waitingOnThem.slice(0, 4).map((t) => `"${t.title}" (${t.peerName})`).join(', ')}${waitingOnThem.length > 4 ? '…' : ''}`)
    if (waitingOnMe.length) lines.push(`${waitingOnMe.length} handoff${waitingOnMe.length > 1 ? 's' : ''} still waiting for you`)
    if (overdue.length) lines.push(`${overdue.length} task${overdue.length > 1 ? 's' : ''} past due`)
    return { at: now, lines, kind: 'evening' }
  }

  async function eveningCheck() {
    const on = (await host.settings.get('dailyDigest').catch(() => true)) !== false
    if (!on) return
    const now = new Date()
    const day = now.toDateString()
    if (now.getHours() < 18 || (await host.storage.get('eveningDay')) === day) return
    await host.storage.set('eveningDay', day)
    digest = buildEvening()
    await host.storage.set('digest', digest as never)
    src.changed()
    src.notify('End of day', digest.lines.slice(0, 2).join(' · '))
  }

  async function dailyCheck() {
    const on = (await host.settings.get('dailyDigest').catch(() => true)) !== false
    if (!on) return
    const now = new Date()
    const day = now.toDateString()
    const last = await host.storage.get('digestDay')
    // After 18:00 the end-of-day digest covers the day, so it doesn't replace a catch-up seconds after it.
    if (last === day || now.getHours() < 9 || now.getHours() >= 18) return
    await host.storage.set('digestDay', day)
    digest = buildDigest()
    await host.storage.set('digest', digest as never)
    src.changed()
    if (!src.focused()) src.notify('Catch up', digest.lines.slice(0, 2).join(' · '))
  }

  // ---- auto-clean ---------------------------------------------------------------------------------
  async function retention() {
    const raw = await host.settings.get('retentionDays').catch(() => 0)
    const days = Number(raw)
    if (!Number.isFinite(days) || days <= 0) return 0
    const cutoff = Date.now() - days * DAY
    let removed = 0
    for (const p of src.peers()) {
      const list = await src.readChat(p.peerId)
      const kept = list.filter((m) => m.at >= cutoff || m.status === 'queued')
      if (kept.length !== list.length) {
        removed += list.length - kept.length
        await src.writeChat(p.peerId, kept)
      }
    }
    await src.pruneHandoffs(cutoff)
    await src.pruneRooms(cutoff)
    if (removed) src.log(`auto-clean removed ${removed} message(s) older than ${days} days`)
    return removed
  }

  return {
    async start() {
      const d = await host.storage.get('digest')
      digest = d && typeof d === 'object' ? (d as unknown as Digest) : null
      await retention().catch((e) => src.log(`auto-clean: ${(e as Error).message}`))
      const digests = () => void dailyCheck().then(eveningCheck).catch((e) => src.log(`digest: ${(e as Error).message}`))
      digests()
      timer = setInterval(() => {
        digests()
        if (new Date().getMinutes() < 10 && new Date().getHours() % 6 === 0) void retention().catch(() => {})
      }, 10 * 60 * 1000)
    },
    stop() {
      if (timer) clearInterval(timer)
    },
    digest: () => digest,
    async refreshDigest() {
      digest = buildDigest()
      await host.storage.set('digest', digest as never)
      return digest
    },
    async dismissDigest() {
      digest = null
      await host.storage.delete('digest')
    },
    search,
    exportChat,
    exportThread,
    exportRoom,
    retention,
    buildDigest,
    buildEvening
  }
}
