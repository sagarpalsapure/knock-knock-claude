// Talking to the background process: its control endpoint (token in KNOCK_HOME/control.json),
// its MCP endpoint, and starting it when it isn't running.
import { spawn } from 'node:child_process'
import { mkdirSync, openSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import plugin from '../plugin/.claude-plugin/plugin.json'
import { knockHome } from './host'

/** KNOCK_TEST_VERSION: tests only, to play a background process left over from an older version. */
export const VERSION: string = process.env.KNOCK_TEST_VERSION || plugin.version
export const CONTROL_PORT = 47823
/** This plugin's agent tools: its own port, so it never collides with another app on 47822. */
export const STANDALONE_MCP_PORT = 47824

type Control = { port: number; token: string; pid: number; mcpPort: number }

export const mcpPort = () => Number(process.env.KNOCK_MCP_PORT || STANDALONE_MCP_PORT)

export function readControl(): Control | null {
  try {
    return JSON.parse(readFileSync(join(knockHome(), 'control.json'), 'utf8')) as Control
  } catch {
    return null
  }
}

export function post(port: number, path: string, body: string, headers: Record<string, string> = {}, timeoutMs = 10000) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: 'POST', timeout: timeoutMs, headers: { 'content-type': 'application/json', accept: 'application/json', ...headers } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', reject)
      }
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(body)
  })
}

/** Name of the MCP server answering on that port, or null. */
export async function probeMcp(port = mcpPort()): Promise<string | null> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'knock-probe', version: VERSION } } })
  try {
    const r = await post(port, '/mcp', body, {}, 1500)
    return (JSON.parse(r.text) as { result?: { serverInfo?: { name?: string } } }).result?.serverInfo?.name ?? null
  } catch {
    return null
  }
}

export class NotRunning extends Error {}

export async function rpc<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<T> {
  const c = readControl()
  if (!c) throw new NotRunning('Knock Knock is not running. Start it with `knock start`.')
  let r: { status: number; text: string }
  try {
    r = await post(c.port, '/rpc', JSON.stringify({ method, params }), { 'x-knock-token': c.token }, timeoutMs)
  } catch (e) {
    if ((e as Error).message === 'timeout')
      throw new Error('Knock Knock is running but did not answer in time. Check with `knock inbox` before trying again.')
    throw new NotRunning('Knock Knock is not running. Start it with `knock start`.')
  }
  const j = JSON.parse(r.text) as { result?: T; error?: string }
  if (r.status === 401) throw new NotRunning('Knock Knock restarted; try again.')
  if (j.error) throw new Error(j.error)
  return j.result as T
}

/** True if version `a` is older than `b` (plain x.y.z numbers). */
export function olderThan(a: string, b: string): boolean {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0)
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0)
  return false
}

/**
 * Starts the background process unless it already answers. One left over from an older version
 * of the plugin (`claude plugin update` doesn't stop it) is replaced: the new hooks rely on
 * requests an old one doesn't know. A newer one is left alone, so an old session can't
 * downgrade it.
 */
export async function ensureDaemon(waitMs = 10000): Promise<'running' | 'starting'> {
  if (await probeMcp()) {
    const running = await rpc<{ version?: string }>('status', {}, 2000).then((s) => s?.version ?? null, () => null)
    if (!running || !olderThan(running, VERSION)) return 'running'
    await rpc('shutdown', {}, 2000).catch(() => {})
    const gone = Date.now() + 5000
    while (Date.now() < gone && (await probeMcp())) await new Promise((r) => setTimeout(r, 200))
  }
  const home = knockHome()
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const out = openSync(join(home, 'daemon.out'), 'a')
  // Not the starting session's id: the daemon serves every session.
  const env = { ...process.env }
  delete env.CLAUDE_CODE_SESSION_ID
  const child = spawn(process.execPath, [process.argv[1], 'daemon'], { detached: true, stdio: ['ignore', out, out], env })
  child.unref()
  const end = Date.now() + waitMs
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 200))
    if ((await probeMcp()) && readControl()) return 'running'
  }
  return 'starting'
}
