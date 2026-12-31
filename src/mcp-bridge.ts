// `knock mcp`: the stdio MCP server Claude Code starts from the plugin's .mcp.json. It makes sure
// the Knock Knock background process runs and relays each JSON-RPC line to its agent tools on
// 127.0.0.1. Tool calls without a session_id get this Claude Code session's id, so replies come
// back to it.
import { createInterface } from 'node:readline'
import { ensureDaemon, mcpPort, post } from './client'

type Msg = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
type Target = { port: number; session: string }

async function resolveTarget(): Promise<Target> {
  await ensureDaemon(15000)
  return { port: mcpPort(), session: process.env.CLAUDE_CODE_SESSION_ID || '' }
}

export async function runBridge(): Promise<void> {
  let target: Promise<Target> | null = null
  const current = () => (target ??= resolveTarget().catch((e) => {
    target = null
    throw e
  }))
  const write = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`)
  const fail = (id: Msg['id'], message: string) => write({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message } })

  const send = async (msg: Msg) => {
    const t = await current()
    const out = structuredClone(msg)
    if (out.method === 'tools/call' && t.session) {
      const args = ((out.params ??= {}).arguments ??= {}) as Record<string, unknown>
      if (args.session_id === undefined || args.session_id === '') args.session_id = t.session
    }
    return post(t.port, '/mcp', JSON.stringify(out), {}, 10 * 60 * 1000)
  }

  const handle = async (line: string) => {
    let msg: Msg
    try {
      msg = JSON.parse(line) as Msg
    } catch {
      return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }
    try {
      let r
      try {
        r = await send(msg)
      } catch (e) {
        // Nothing listening any more (the background process stopped): start it again, once.
        // Only then: after a timeout the call may have gone through, and a retry would send it twice.
        if ((e as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw e
        target = null
        r = await send(msg)
      }
      if (r.status === 202 || !r.text) return
      process.stdout.write(`${r.text.trim()}\n`)
    } catch (e) {
      if (msg.id !== undefined && msg.id !== null) fail(msg.id, `Knock Knock is not reachable: ${(e as Error).message}. Run \`knock start\`.`)
    }
  }

  void current().catch(() => {})
  const rl = createInterface({ input: process.stdin })
  const inflight = new Set<Promise<unknown>>()
  rl.on('line', (line) => {
    if (!line.trim()) return
    const p: Promise<unknown> = handle(line).finally(() => inflight.delete(p))
    inflight.add(p)
  })
  await new Promise<void>((resolve) => rl.on('close', () => resolve()))
  await Promise.allSettled([...inflight])
}
