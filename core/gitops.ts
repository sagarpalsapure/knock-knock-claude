// Git, for diffs between colleagues and for spotting two people editing the same file. Only
// read-only commands run on their own; `git apply` runs only after the person presses Apply.
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** Diffs bigger than this aren't sent. */
export const MAX_DIFF = 1024 * 1024
const MAX_FILES_PER_REPO = 100
const MAX_REPOS = 10

export function git(cwd: string, args: string[], input?: string, timeoutMs = 15000): Promise<string> {
  return new Promise((ok, fail) => {
    const child = execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return fail(new Error(String(stderr || err.message).trim().split('\n').slice(0, 6).join('\n')))
      ok(String(stdout))
    })
    if (input !== undefined) {
      child.stdin?.end(input)
    }
  })
}

/** github.com/acme/app for git@github.com:acme/app.git, https://x@github.com/acme/app, … */
export function normaliseRemote(url: string): string {
  return url
    .trim()
    .replace(/^[a-z+]+:\/\//i, '')
    .replace(/^[^@/]+@/, '')
    .replace(/:(?!\d)/, '/')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/** The same repo on two laptops gets the same key; the URL itself isn't sent. */
export const repoKey = (remote: string) => createHash('sha256').update(normaliseRemote(remote)).digest('hex').slice(0, 16)

export type RepoInfo = { root: string; repo: string; branch: string; key: string }

export async function repoInfo(path: string): Promise<RepoInfo> {
  const dir = resolve(path)
  if (!existsSync(dir)) throw new Error(`No folder at ${path}`)
  const root = (await git(dir, ['rev-parse', '--show-toplevel'])).trim()
  const branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'HEAD')).trim()
  const remote = (await git(root, ['remote', 'get-url', 'origin']).catch(() => '')).trim()
  const name = remote ? normaliseRemote(remote).split('/').slice(-1)[0] : root.split('/').pop() || 'repo'
  return { root, repo: name, branch, key: remote ? repoKey(remote) : `local-${repoKey(root)}` }
}

/** Uncommitted changes to tracked files, against HEAD (staged and unstaged together). */
export async function diffOf(path: string): Promise<RepoInfo & { text: string; files: number }> {
  const info = await repoInfo(path)
  const text = await git(info.root, ['diff', 'HEAD', '--no-color', '--no-ext-diff'])
  if (!text.trim()) throw new Error(`No uncommitted changes to tracked files in ${info.repo} (${info.branch}).`)
  if (Buffer.byteLength(text) > MAX_DIFF) throw new Error(`The diff in ${info.repo} is over 1 MB; send it as a file or a branch instead.`)
  const files = (text.match(/^diff --git /gm) ?? []).length
  return { ...info, text, files }
}

/** `git apply --3way`: conflicts end up as conflict markers, like a merge. */
export async function applyDiff(path: string, text: string): Promise<string> {
  const info = await repoInfo(path)
  if (!existsSync(join(info.root, '.git'))) throw new Error('Not a git worktree.')
  try {
    await git(info.root, ['apply', '--3way', '--whitespace=nowarn', '-'], text, 30000)
  } catch (e) {
    throw new Error(`git apply failed in ${info.repo}: ${(e as Error).message}`)
  }
  const st = await git(info.root, ['status', '--porcelain', '--untracked-files=no']).catch(() => '')
  const conflicts = st.split('\n').filter((l) => /^(UU|AA|DU|UD)/.test(l)).length
  return conflicts ? `Applied with ${conflicts} conflict${conflicts > 1 ? 's' : ''} to resolve in ${info.repo}.` : `Applied cleanly in ${info.repo} (${info.branch}).`
}

/** Uncommitted tracked files in each worktree that has a remote, grouped by repo. */
export async function editsIn(paths: string[]): Promise<RepoEdits[]> {
  const out = new Map<string, RepoEdits>()
  for (const p of paths.slice(0, 30)) {
    if (out.size >= MAX_REPOS) break
    try {
      const info = await repoInfo(p)
      if (info.key.startsWith('local-')) continue
      const st = await git(info.root, ['status', '--porcelain', '--untracked-files=no'], undefined, 8000)
      const files = st
        .split('\n')
        .map((l) => l.slice(3).trim())
        .map((f) => (f.includes(' -> ') ? f.split(' -> ')[1] : f))
        .filter(Boolean)
      if (!files.length) continue
      const prev = out.get(info.key)
      const merged = [...new Set([...(prev?.files ?? []), ...files])].slice(0, MAX_FILES_PER_REPO)
      out.set(info.key, { key: info.key, repo: info.repo, branch: prev?.branch ?? info.branch, files: merged })
    } catch {
      // not a repo, or git missing
    }
  }
  return [...out.values()]
}

/** Files both sides changed, per repo. */
export function overlaps(mine: RepoEdits[], theirs: RepoEdits[]): { repo: string; files: string[] }[] {
  const res: { repo: string; files: string[] }[] = []
  for (const t of theirs) {
    const m = mine.find((x) => x.key === t.key)
    if (!m) continue
    const set = new Set(m.files)
    const files = t.files.filter((f) => set.has(f))
    if (files.length) res.push({ repo: m.repo, files })
  }
  return res
}
