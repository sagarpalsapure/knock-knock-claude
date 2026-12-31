// Where the person's agents live. The daemon plugs in the Claude Code session registry
// (src/claude-agents.ts) with useAgentBackend before the core starts.
export type LocalAgent = {
  sessionId: string
  kind: 'chat' | 'terminal'
  agent: string
  state: string
  title: string
  workspace: string
  repo: string
  worktreeId: string
  updatedAt: number
}

export type DeliveryTarget =
  | { type: 'session'; sessionId: string }
  | { type: 'handle'; handle: string }
  | { type: 'new'; worktreeId: string; agent?: string }

export type Delivered = { sessionId: string | null; handle: string | null; title: string }

export type AgentBackend = {
  listLocalAgents: () => Promise<LocalAgent[]>
  deliverToAgent: (target: DeliveryTarget, text: string, subject: string) => Promise<Delivered>
  listWorktrees: () => Promise<{ path: string; name: string; branch: string }[]>
}

let backend: AgentBackend | null = null
export function useAgentBackend(b: AgentBackend | null): void {
  backend = b
}

function need(): AgentBackend {
  if (!backend) throw new Error('No agent backend: the Knock Knock daemon has not started.')
  return backend
}

export const listLocalAgents = (): Promise<LocalAgent[]> => need().listLocalAgents()
export const deliverToAgent = (target: DeliveryTarget, text: string, subject: string): Promise<Delivered> =>
  need().deliverToAgent(target, text, subject)
export const listWorktrees = (): Promise<{ path: string; name: string; branch: string }[]> => need().listWorktrees()
