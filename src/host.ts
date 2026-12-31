// The host the Knock Knock core (core/) runs on inside the background daemon: it implements
// the HostApi interface from core/host-api.ts. Storage and settings are JSON files in KNOCK_HOME,
// notifications go through macOS Notification Center, and panel requests become local RPC
// methods the `knock` CLI calls.
import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HostApi } from '../core/host-api'

type Json = string | number | boolean | null | Json[] | { [k: string]: Json }
type Listener = (change: { key: string }) => void
type Handler = (input: unknown, context: unknown) => unknown

export type HostEvent = { seq: number; at: number; event: string; payload: unknown }

export type StandaloneHost = {
  api: HostApi
  /** Panel request handlers the worker registered, by name. */
  request: (name: string, input: unknown) => Promise<unknown>
  command: (id: string) => Promise<unknown>
  /** Latest status bar text the worker set. */
  status: () => { text: string; tooltip: string } | null
  events: (since: number) => HostEvent[]
  setSetting: (key: string, value: Json) => Promise<void>
  getSettings: () => Record<string, Json>
  /** Writes pending storage to disk now. */
  flush: () => void
}

type ManifestSetting = { key: string; default?: Json }

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return fallback
  }
}

function writeAtomic(path: string, data: string) {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, data, { mode: 0o600 })
  renameSync(tmp, path)
}

export const appleString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

export function notifyDesktop(title: string, body?: string) {
  if (process.env.KNOCK_NO_NOTIFY === '1' || process.platform !== 'darwin') return
  const script = `display notification ${appleString(body ?? '')} with title ${appleString(title)}`
  execFile('osascript', ['-e', script], { timeout: 5000 }, () => {})
}

/**
 * Asks the person, outside any agent, to approve something. Resolves true only when they press
 * Approve. Agents can run the `knock` CLI, so approvals never rest on the CLI call alone.
 * KNOCK_CONFIRM_CMD replaces the dialog (tests): exit 0 approves.
 */
export function confirmWithPerson(message: string): Promise<boolean> {
  const custom = process.env.KNOCK_CONFIRM_CMD
  if (custom) return new Promise((resolve) => execFile('/bin/sh', ['-c', custom, 'knock-confirm', message], { timeout: 30000 }, (err) => resolve(!err)))
  if (process.platform !== 'darwin') return Promise.reject(new Error('Approving from Claude Code needs macOS for now (the approval dialog). It needs a confirmation dialog this platform does not have yet.'))
  const script = `display dialog ${appleString(message)} with title "Knock Knock" buttons {"Cancel", "Approve"} default button "Cancel" cancel button "Cancel" with icon caution giving up after 120`
  return new Promise((resolve) =>
    execFile('osascript', ['-e', script], { timeout: 130000 }, (err, stdout) => resolve(!err && /button returned:Approve/.test(String(stdout)) && !/gave up:true/.test(String(stdout))))
  )
}

export function createHost(home: string, settingsSpec: ManifestSetting[]): StandaloneHost {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const storagePath = join(home, 'storage.json')
  const settingsPath = join(home, 'settings.json')
  const secretsPath = join(home, 'secrets.json')
  const logPath = join(home, 'daemon.log')

  const store: Record<string, Json> = readJson(storagePath, {})
  const defaults: Record<string, Json> = {}
  for (const s of settingsSpec) if (s.default !== undefined) defaults[s.key] = s.default
  const chosen: Record<string, Json> = readJson(settingsPath, {})
  const secrets: Record<string, string> = readJson(secretsPath, {})

  const storageListeners = new Set<Listener>()
  const settingsListeners = new Set<Listener>()
  const handlers = new Map<string, Handler>()
  const commands = new Map<string, (args: unknown, ctx: unknown) => unknown>()
  const log: HostEvent[] = []
  let seq = 0
  let statusBar: { text: string; tooltip: string } | null = null

  let dirty = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = null
    if (!dirty) return
    dirty = false
    writeAtomic(storagePath, JSON.stringify(store))
  }
  const touch = (key: string) => {
    dirty = true
    if (!timer) timer = setTimeout(flush, 250)
    for (const l of storageListeners) l({ key })
  }

  const emit = (event: string, payload: unknown) => {
    log.push({ seq: ++seq, at: Date.now(), event, payload })
    if (log.length > 500) log.splice(0, log.length - 500)
  }

  const disposable = (fn: () => void = () => {}) => ({ dispose: fn })
  const writeLog = (m: string) => {
    try {
      appendFileSync(logPath, `${new Date().toISOString()} ${m}\n`)
    } catch {
      // log is best effort
    }
  }
  // The worker logs through console.log; keep it in the log file.
  console.log = (...a: unknown[]) => writeLog(a.map(String).join(' '))
  console.error = (...a: unknown[]) => writeLog(`ERROR ${a.map(String).join(' ')}`)

  const hostCall = async (method: string, params: Record<string, unknown> = {}) => {
    if (method === 'notifications.show') {
      const title = String(params.title ?? 'Knock Knock')
      const body = params.body === undefined ? undefined : String(params.body)
      emit('notification', { title, body })
      notifyDesktop(title, body)
      return null
    }
    if (method === 'statusBar.update') {
      statusBar = { text: String(params.text ?? ''), tooltip: String(params.tooltip ?? '') }
      return null
    }
    const e = new Error(`unknown_method: ${method}`) as Error & { code: string }
    e.code = 'unknown_method'
    throw e
  }

  const api = {
    api: { major: 1, minor: 999 },
    commands: {
      register(id: string, handler: (args: unknown, ctx: unknown) => unknown) {
        commands.set(id, handler)
        return disposable(() => commands.delete(id))
      }
    },
    events: { on: () => disposable() },
    hooks: { on: () => disposable() },
    host: { call: hostCall, has: (m: string) => m === 'notifications.show' || m === 'statusBar.update' },
    panels: {
      handle(name: string, handler: Handler) {
        handlers.set(name, handler)
        return disposable(() => handlers.delete(name))
      },
      post(event: string, payload?: unknown) {
        emit(event, event === 'state.changed' || event === 'handoffs.changed' ? null : payload)
      }
    },
    storage: {
      get: async (key: string) => (key in store ? store[key] : null),
      set: async (key: string, value: Json) => {
        store[key] = value
        touch(key)
      },
      delete: async (key: string) => {
        delete store[key]
        touch(key)
      },
      keys: async () => Object.keys(store),
      onDidChange(l: Listener) {
        storageListeners.add(l)
        return disposable(() => storageListeners.delete(l))
      }
    },
    settings: {
      get: async (key?: string) => (key === undefined ? { ...defaults, ...chosen } : key in chosen ? chosen[key] : defaults[key]),
      set: async (key: string, value: Json) => setSetting(key, value),
      onDidChange(l: Listener) {
        settingsListeners.add(l)
        return disposable(() => settingsListeners.delete(l))
      }
    },
    secrets: {
      get: async (key: string) => secrets[key] ?? null,
      set: async (key: string, value: string) => {
        secrets[key] = value
        writeAtomic(secretsPath, JSON.stringify(secrets))
      },
      delete: async (key: string) => {
        delete secrets[key]
        writeAtomic(secretsPath, JSON.stringify(secrets))
      }
    },
    grantedCapabilities: ['storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    log: writeLog
  }

  async function setSetting(key: string, value: Json) {
    const want = typeof defaults[key]
    if (key in defaults && want !== typeof value) throw new Error(`${key} must be a ${want}`)
    chosen[key] = value
    writeAtomic(settingsPath, JSON.stringify(chosen, null, 2))
    for (const l of settingsListeners) l({ key })
  }

  const context = () => ({ panel: { id: 'cli', surface: 'panel', contributionId: 'cli' }, signal: new AbortController().signal })

  return {
    api: api as unknown as HostApi,
    async request(name, input) {
      const h = handlers.get(name)
      if (!h) throw new Error(`Unknown request: ${name}`)
      return h(input, context())
    },
    async command(id) {
      const c = commands.get(id)
      if (!c) throw new Error(`Unknown command: ${id}`)
      return c(undefined, { signal: new AbortController().signal })
    },
    status: () => statusBar,
    events: (since) => log.filter((e) => e.seq > since),
    setSetting,
    getSettings: () => ({ ...defaults, ...chosen }),
    flush
  }
}

export const knockHome = () => process.env.KNOCK_HOME || join(process.env.HOME || '.', '.knock-knock')
