// A minimal MCP server (Streamable HTTP, JSON responses) that the worker runs on 127.0.0.1 only.
// The plugin's stdio bridge (src/mcp-bridge.ts) relays each Claude session to it, so the session can send handoffs to a colleague with the knock_* tools.
import { createServer, request, type IncomingMessage, type Server } from 'node:http'

export const MCP_PORT = 47822
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

export type ToolDef = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  handler: (args: Record<string, unknown>) => Promise<unknown>
}

type RpcRequest = { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: Record<string, unknown> }

function readBody(req: IncomingMessage, limit = 256 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) {
        reject(new Error('too_large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export class McpServer {
  private server: Server | null = null
  private tools = new Map<string, ToolDef>()
  port: number | null = null
  error: string | null = null

  private info: { name: string; version: string; instructions: string }
  private log: (m: string) => void

  constructor(info: { name: string; version: string; instructions: string }, log: (m: string) => void = () => {}) {
    this.info = info
    this.log = log
  }

  add(tool: ToolDef): void {
    this.tools.set(tool.name, tool)
  }

  start(port = MCP_PORT): Promise<void> {
    return new Promise((resolve) => {
      const server = createServer((req, res) => void this.onRequest(req, res))
      this.server = server
      server.once('error', (e: Error) => {
        void this.whoHolds(port).then((name) => {
          this.error =
            name === this.info.name
              ? 'Another copy of Knock Knock is running on this computer. Run knock stop, then start one copy, or your agents see every tool twice and colleagues see you twice.'
              : `Agent tools unavailable: port ${port} is in use (${e.message})`
          this.log(this.error)
          resolve()
        })
      })
      server.listen(port, '127.0.0.1', () => {
        const addr = server.address()
        this.port = typeof addr === 'object' && addr ? addr.port : port
        this.log(`mcp listening on 127.0.0.1:${this.port}`)
        resolve()
      })
    })
  }

  /** The MCP server name answering on this port, if any (node:http, like the rest of the worker). */
  private whoHolds(port: number): Promise<string | null> {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name: 'knock-knock-probe', version: '1' } }
    })
    return new Promise((resolve) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/mcp', method: 'POST', timeout: 1500, headers: { 'content-type': 'application/json', accept: 'application/json' } },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            try {
              const j = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { result?: { serverInfo?: { name?: string } } }
              resolve(j.result?.serverInfo?.name ?? null)
            } catch {
              resolve(null)
            }
          })
          res.on('error', () => resolve(null))
        }
      )
      req.on('timeout', () => req.destroy())
      req.on('error', () => resolve(null))
      req.end(body)
    })
  }

  stop(): Promise<void> {
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()))
  }

  private async onRequest(req: IncomingMessage, res: import('node:http').ServerResponse) {
    const send = (status: number, body?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, body === undefined ? headers : { 'content-type': 'application/json', ...headers })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    }
    // Loopback only, and never from a web page (DNS rebinding or a page posting to localhost).
    const host = String(req.headers.host ?? '')
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return send(403, { error: 'bad_host' })
    if (req.headers.origin) return send(403, { error: 'browser_requests_refused' })
    if ((req.url ?? '').split('?')[0] !== '/mcp') return send(404, { error: 'not_found' })
    if (req.method === 'GET' || req.method === 'DELETE') return send(405, undefined, { allow: 'POST' })
    if (req.method !== 'POST') return send(405, undefined, { allow: 'POST' })
    let payload: unknown
    try {
      payload = JSON.parse(await readBody(req))
    } catch {
      return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }
    const batch = Array.isArray(payload) ? payload : [payload]
    const answers = (await Promise.all(batch.map((m) => this.handle(m as RpcRequest)))).filter((a) => a !== null)
    if (!answers.length) return send(202)
    send(200, Array.isArray(payload) ? answers : answers[0])
  }

  private async handle(msg: RpcRequest): Promise<unknown> {
    const isNotification = msg.id === undefined || msg.id === null
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id, result })
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } })
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid request')
    if (isNotification) return null
    switch (msg.method) {
      case 'initialize': {
        const asked = String(msg.params?.protocolVersion ?? '')
        return ok({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.info.name, version: this.info.version },
          instructions: this.info.instructions
        })
      }
      case 'ping':
        return ok({})
      case 'tools/list':
        return ok({
          tools: [...this.tools.values()].map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
        })
      case 'tools/call': {
        const name = String(msg.params?.name ?? '')
        const tool = this.tools.get(name)
        if (!tool) return fail(-32602, `Unknown tool: ${name}`)
        const args = (msg.params?.arguments as Record<string, unknown>) ?? {}
        try {
          const out = await tool.handler(args)
          const text = typeof out === 'string' ? out : JSON.stringify(out, null, 2)
          return ok({ content: [{ type: 'text', text }] })
        } catch (e) {
          return ok({ content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true })
        }
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`)
    }
  }
}
