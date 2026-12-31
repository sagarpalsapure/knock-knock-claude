// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

/** A task past its due date and not finished: one rule for the Board, the evening digest and the "Due now" nudge. */
export const isOverdue = (t: HandoffThread, now = Date.now()) =>
  !!t.due && t.due < now && t.status !== 'closed' && t.status !== 'declined' && t.status !== 'failed' && t.progress !== 'done'

declare global {
  /** Another computer running Knock Knock on the same network. */
  interface LanPeer {
    id: string
    name: string
    host: string
    ip: string
    port: number
    lastSeen: number
    online: boolean
    /** Protocol version from its beacon. */
    v?: number
    /** Runs a Knock Knock too old to connect to (before 0.3). */
    outdated?: boolean
    /** Found through Tailscale rather than this Wi-Fi. */
    via?: 'tailscale'
  }

  /** A nudge you set on a message or for yourself; only on this laptop. */
  interface Reminder {
    id: string
    text: string
    due: number
    createdAt: number
    peerId?: string
    peerName?: string
    roomId?: string
    messageId?: string
  }

  /** "When this agent session finishes, send its summary to this colleague." */
  interface Watch {
    id: string
    sessionId: string
    title: string
    peerId: string
    peerName: string
    note: string
    createdAt: number
    /** Seen working since it was set up; it fires when it stops. */
    sawBusy: boolean
  }

  /** important: only handoffs, knocks, mentions and reminders. Quiet hours hold everything back. */
  interface NotifyPrefs {
    level: 'all' | 'important'
    quiet: { on: boolean; from: number; to: number }
  }

  interface ExtrasState {
    reminders: Reminder[]
    watches: Watch[]
    prefs: NotifyPrefs
  }

  type LinkState = 'outgoing' | 'incoming' | 'connected'

  /** A connection (or a request for one) with a peer. */
  interface LanLink {
    peerId: string
    name: string
    state: LinkState
    since: number
    unread: number
    online: boolean
    /** Six digits both sides derive from the link key: equal codes mean nobody is in the middle. */
    code: string | null
    /** Both sides run 0.4+: bodies are encrypted, not just signed. */
    encrypted: boolean
    /** Latest chat line, for the chat list. */
    last?: { text: string; at: number; from: 'me' | 'them' } | null
    /** Their protocol: 4+ runs Knock Knock 0.5 (reactions, ticks, edits, rooms, presence). */
    pv: number
    /** What they chose to share about themselves (0.5+). */
    presence?: Presence | null
    /** Messages waiting in the outbox for them. */
    queued: number
  }

  /** Someone's status, shared with connected colleagues. Agents and edits only when they opted in. */
  interface Presence {
    text: string
    focus: boolean
    /** Focus ends at this time (ms), if set. */
    until?: number | null
    agents?: { title: string; state: string; repo: string }[]
    edits?: RepoEdits[]
    at: number
  }

  /** Uncommitted files in one repo. `key` is a hash of the normalised remote URL. */
  interface RepoEdits {
    key: string
    repo: string
    branch: string
    files: string[]
  }

  /** Both of you have uncommitted changes to the same file in the same repo. */
  interface Collision {
    peerId: string
    name: string
    repo: string
    files: string[]
  }

  interface MyStatus {
    text: string
    focus: boolean
    until: number | null
    shareAgents: boolean
    shareEdits: boolean
  }

  /** A file sent or received. `path`: where it is on this laptop (null if unknown). */
  interface FileRef {
    name: string
    size: number
    path: string | null
  }

  type Reactions = Record<string, ('me' | 'them')[]>

  interface ChatMessage {
    id: string
    from: 'me' | 'them'
    text: string
    at: number
    /** A code snippet: `text` is the code. */
    code?: { language: string }
    file?: FileRef
    /** Mine only. queued: waiting for them to come online. sent: their laptop has it. read: they opened the chat. */
    status?: 'queued' | 'sent' | 'read'
    /** Theirs only: a read receipt went back. */
    seen?: boolean
    replyTo?: { id: string; text: string; from: 'me' | 'them' }
    edited?: number
    deleted?: boolean
    reactions?: Reactions
  }

  /** A message in a team room. The hub (the room's creator) relays every message to the others. */
  interface RoomMessage {
    id: string
    author: string
    /** Your own message. */
    mine: boolean
    text: string
    at: number
    /** Calls you out by name, @here or @everyone. */
    mention?: boolean
  }

  interface Room {
    id: string
    name: string
    /** 'me' when you created it, else the colleague who did; everything goes through them. */
    hub: string
    hubName: string
    members: { peerId: string | null; name: string }[]
    messages: RoomMessage[]
    unread: number
    createdAt: number
  }

  interface Digest {
    at: number
    lines: string[]
    /** morning: what's waiting. evening: what happened today and what is still open. */
    kind?: 'morning' | 'evening'
  }

  interface SearchHit {
    type: 'chat' | 'handoff' | 'note' | 'room'
    peerId: string | null
    name: string
    threadId?: string
    roomId?: string
    text: string
    at: number
  }

  interface HandoffTemplate {
    id: string
    name: string
    kind: HandoffKind
    title: string
    body: string
    builtIn?: boolean
  }

  interface LocalWorktree {
    path: string
    name: string
    branch: string
  }

  type HandoffKind = 'task' | 'context' | 'question' | 'update'
  /** sent: yours, nothing waiting. pending: waiting for your decision. delivered: theirs, in one of your sessions. */
  type HandoffStatus = 'sent' | 'pending' | 'delivered' | 'declined' | 'failed' | 'closed'

  interface HandoffMessage {
    id: string
    from: 'me' | 'them'
    body: string
    at: number
    delivered?: boolean
    dismissed?: boolean
    files?: FileRef[]
    /** A git diff to apply (0.5+). */
    diff?: { text: string; repo: string; branch: string; key: string; applied?: string }
  }

  type HandoffProgress = 'todo' | 'doing' | 'done'

  /** A handoff conversation between this person's agents and one colleague's agents. */
  interface HandoffThread {
    id: string
    peerId: string
    peerName: string
    /** out: started here. in: a colleague started it. */
    direction: 'out' | 'in'
    kind: HandoffKind
    title: string
    createdAt: number
    updatedAt: number
    status: HandoffStatus
    /** What the colleague did with a thread you started. */
    remote?: 'waiting' | 'delivered' | 'replied' | 'declined' | 'closed'
    /** The local session that started (out) or received (in) the thread; replies and follow-ups go there. */
    origin: { sessionId: string | null; handle: string | null; title: string } | null
    wasDelivered?: boolean
    error?: string
    /** Sent to several colleagues at once: the others in the group. */
    group?: { id: string; others: string[] }
    messages: HandoffMessage[]
    /** Tasks: where the person doing it is, set by them or their agent. */
    progress?: HandoffProgress
    progressNote?: string
    /** Hidden from "needs you" until then. */
    snoozedUntil?: number
    reactions?: Reactions
    /** Delivered without a press because you turned on auto-answer for this colleague. */
    autoAnswered?: boolean
    /** Waiting in the outbox for them to come online. */
    queued?: boolean
    /** A due date you set for a task (this laptop only). */
    due?: number
    /** The due date the "Due now" nudge was sent for; a new due date sends a new one. */
    dueNotified?: number
  }

  type HistoryEventKind =
    | 'sent'
    | 'received'
    | 'delivered'
    | 'they_delivered'
    | 'declined'
    | 'they_declined'
    | 'closed'
    | 'they_closed'
    | 'replied'
    | 'reply_received'
    | 'file_sent'
    | 'file_received'
    | 'progress'
    | 'they_progress'
    | 'diff_applied'
    | 'auto_answered'

  /** One line in the history: who handed what to whom, and what happened to it. */
  interface HistoryEvent {
    id: string
    at: number
    peerId: string
    peerName: string
    event: HistoryEventKind
    title: string
    threadId?: string
    kind?: HandoffKind
    detail?: string
  }

  interface SharedNote {
    id: string
    author: 'me' | 'them'
    authorName: string
    text: string
    at: number
  }

  interface PeerPrefs {
    allow: boolean
    /** Deliver their questions to this session without asking (read-only instruction). Off unless set. */
    autoAnswer?: { sessionId: string; title: string } | null
  }

  interface HandoffState {
    threads: HandoffThread[]
    prefs: Record<string, PeerPrefs>
    settings: { autoReplies: boolean; autoFollowups: boolean }
    agentTools: { port: number | null; error: string | null }
  }

  interface LocalAgentRow {
    sessionId: string
    kind: 'chat' | 'terminal'
    agent: string
    state: string
    title: string
    workspace: string
  }

  type HandoffTarget = { type: 'session'; sessionId: string } | { type: 'new'; worktreeId: string; agent?: string }

  interface LanState {
    me: { id: string; name: string; ips: string[]; port: number | null; error: string | null; notice: string | null; invite?: { code: string; until: number } | null }
    peers: LanPeer[]
    links: LanLink[]
    status: MyStatus
    collisions: Collision[]
    digest: Digest | null
    rooms: Room[]
    extras?: ExtrasState
  }
}

/** Request names the core answers and the input/output each takes (documentation; handlers take loose input). */
export interface PluginRequests {
  'state.get': { output: LanState }
  'peer.connect': { input: { peerId: string }; output: LanState }
  'peer.connectAddress': { input: { address: string }; output: LanState }
  'invite.create': { output: LanState }
  'invite.cancel': { output: LanState }
  'link.accept': { input: { peerId: string }; output: LanState }
  'link.decline': { input: { peerId: string }; output: LanState }
  'link.disconnect': { input: { peerId: string }; output: LanState }
  'notice.dismiss': { output: LanState }
  'chat.get': { input: { peerId: string }; output: ChatMessage[] }
  /** With `language`, the text is sent as a code snippet. */
  'chat.send': { input: { peerId: string; text: string; language?: string; replyTo?: string }; output: ChatMessage[] }
  'chat.edit': { input: { peerId: string; id: string; text: string }; output: ChatMessage[] }
  'chat.delete': { input: { peerId: string; id: string }; output: ChatMessage[] }
  /** Toggle a reaction on a message (`id`) or a handoff card (`threadId`). */
  'react': { input: { peerId: string; id?: string; threadId?: string; emoji: string }; output: { ok: true } }
  'search': { input: { q: string }; output: SearchHit[] }
  /** Writes Markdown to Downloads › Knock Knock › exports and shows it in Finder. */
  'export': { input: { peerId?: string; threadId?: string; roomId?: string }; output: { path: string } }
  'status.set': { input: Partial<MyStatus>; output: LanState }
  'digest.get': { output: LanState }
  'digest.dismiss': { output: LanState }
  'room.create': { input: { name: string; peerIds: string[] }; output: LanState }
  'room.get': { input: { roomId: string }; output: Room | null }
  'room.send': { input: { roomId: string; text: string }; output: Room | null }
  'room.read': { input: { roomId: string }; output: LanState }
  'room.leave': { input: { roomId: string }; output: LanState }
  'room.view': { input: { roomId: string | null }; output: { ok: true } }
  /** One path per line. */
  'chat.sendFile': { input: { peerId: string; path: string }; output: ChatMessage[] }
  'file.reveal': { input: { path: string }; output: { ok: true } }
  'history.get': { input: { peerId?: string | null }; output: HistoryEvent[] }
  'chat.read': { input: { peerId: string }; output: LanState }
  /** Which chat the panel has open (null when none), so the worker skips its notifications. */
  'chat.view': { input: { peerId: string | null }; output: { ok: true } }
  /** Broadcast a discovery beacon that asks every peer to answer now. */
  'peers.refresh': { output: LanState }
  'handoffs.get': { output: HandoffState }
  /** This laptop's agent sessions and workspaces, to pick where a handoff goes. */
  'handoffs.agents': { output: { agents: LocalAgentRow[]; workspaces: { worktreeId: string; name: string }[] } }
  'handoff.deliver': { input: { threadId: string; target: HandoffTarget }; output: HandoffState }
  /** Decline a new handoff, or dismiss new messages in a thread without delivering them. */
  'handoff.dismiss': { input: { threadId: string }; output: HandoffState }
  'handoff.close': { input: { threadId: string }; output: HandoffState }
  'handoff.reply': { input: { threadId: string; body: string }; output: HandoffState }
  /** One colleague or several; `files` is one path per line. */
  'handoff.prefs': { input: { peerId: string; allow?: boolean; autoAnswer?: { sessionId: string; title: string } | null }; output: HandoffState }
  'handoff.progress': { input: { threadId: string; progress: HandoffProgress; note?: string }; output: HandoffState }
  'handoff.snooze': { input: { threadId: string; until: number | null }; output: HandoffState }
  /** Run `git apply --3way` for a diff in a handoff, inside one of your worktrees. */
  'handoff.applyDiff': { input: { threadId: string; messageId: string; path: string }; output: HandoffState }
  /** One colleague or several; `files` is one path per line; `diffFrom` attaches that worktree's uncommitted changes. */
  'handoff.send': {
    input: { peerIds: string[]; kind: HandoffKind; title: string; body: string; files?: string; diffFrom?: string }
    output: HandoffState
  }
  /** Ask one of your own sessions to summarise itself and send it to a colleague as context. */
  'handoff.shareContext': { input: { peerId: string; sessionId: string }; output: { ok: true } }
  'worktrees.get': { output: LocalWorktree[] }
  'templates.get': { output: HandoffTemplate[] }
  'templates.save': { input: { name: string; kind: HandoffKind; title: string; body: string }; output: HandoffTemplate[] }
  'templates.delete': { input: { id: string }; output: HandoffTemplate[] }
  'notes.get': { input: { peerId: string }; output: SharedNote[] }
  'notes.add': { input: { peerId: string; text: string }; output: SharedNote[] }
  'reminder.add': { input: { text: string; due: number; peerId?: string | null; roomId?: string | null; messageId?: string | null }; output: LanState }
  'reminder.remove': { input: { id: string }; output: LanState }
  /** When that agent session stops working, ask it to send its summary to the colleague. */
  'watch.add': { input: { sessionId: string; title?: string; peerId: string; note?: string }; output: LanState }
  'watch.remove': { input: { id: string }; output: LanState }
  'notify.set': { input: { level?: NotifyPrefs['level']; quiet?: Partial<NotifyPrefs['quiet']> }; output: LanState }
  'handoff.due': { input: { threadId: string; due: number | null }; output: HandoffState }
}
export interface PluginPanelEvents {
  /** The whole picture, posted whenever peers, links or unread counts change. */
  'state.changed': LanState
  /** A message arrived or was sent. */
  'chat.message': { peerId: string; message: ChatMessage }
  'handoffs.changed': HandoffState
  'notes.changed': { peerId: string }
  'history.changed': { at: number }
  /** A chat message changed (tick, edit, delete, reaction). */
  'chat.updated': { peerId: string; message: ChatMessage }
  'room.changed': { roomId: string }
}
