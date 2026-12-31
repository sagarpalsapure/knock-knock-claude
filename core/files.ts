// Files between colleagues. The sender's worker reads a path (typed in the panel or given by an
// agent), and the receiver's worker saves it under ~/Downloads/Knock Knock/<colleague>/. Nothing is
// opened or run; the panel can only reveal a received file in Finder.
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'

/** Per file and per send (all attachments together). Bodies are base64 and then sealed. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024
export const MAX_FILES = 10

export type FileWire = { name: string; size: number; sha256: string; data: string }
export type FileRef = { name: string; size: number; path: string | null }

export const inboxRoot = () => process.env.KNOCK_INBOX || join(homedir(), 'Downloads', 'Knock Knock')

export function expandPath(p: string): string {
  const t = p.trim().replace(/^["']|["']$/g, '')
  if (t === '~') return homedir()
  if (t.startsWith('~/')) return join(homedir(), t.slice(2))
  return resolve(t)
}

export function formatSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** Reads files to send; one error names the path that failed. */
export async function readForSend(paths: string[]): Promise<{ wire: FileWire[]; refs: FileRef[] }> {
  const list = paths.map((p) => p.trim()).filter(Boolean)
  if (list.length > MAX_FILES) throw new Error(`Send at most ${MAX_FILES} files at once.`)
  const wire: FileWire[] = []
  const refs: FileRef[] = []
  let total = 0
  for (const raw of list) {
    const path = expandPath(raw)
    const st = await stat(path).catch(() => null)
    if (!st) throw new Error(`No file at ${raw}`)
    if (!st.isFile()) throw new Error(`${raw} is not a file (folders aren't supported; zip it first).`)
    total += st.size
    if (st.size > MAX_FILE_BYTES || total > MAX_FILE_BYTES) {
      throw new Error(`Files can be up to ${formatSize(MAX_FILE_BYTES)} in total per send; ${basename(path)} is ${formatSize(st.size)}.`)
    }
    const buf = await readFile(path)
    wire.push({ name: basename(path), size: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), data: buf.toString('base64') })
    refs.push({ name: basename(path), size: buf.length, path })
  }
  return { wire, refs }
}

/** A file or folder name that can't climb out of its folder or hide. */
export function safeName(name: string, fallback = 'file'): string {
  const base = String(name).split(/[\\/]/).pop() ?? ''
  let clean = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120)
  if (!clean || clean === '.' || clean === '..') clean = fallback
  if (clean.startsWith('.')) clean = `_${clean}`
  return clean
}

/** Checks one incoming file; throws on anything off. */
export function checkWire(f: unknown): FileWire {
  const w = f as FileWire
  if (!w || typeof w.name !== 'string' || typeof w.data !== 'string' || typeof w.sha256 !== 'string') throw new Error('bad_file')
  const buf = Buffer.from(w.data, 'base64')
  if (buf.length !== w.size || buf.length > MAX_FILE_BYTES) throw new Error('bad_file_size')
  if (createHash('sha256').update(buf).digest('hex') !== w.sha256) throw new Error('bad_file_hash')
  return w
}

/** Saves under the inbox, never overwriting: "report.pdf", "report (2).pdf", … */
export async function saveIncoming(folder: string[], f: FileWire): Promise<FileRef> {
  const dir = join(inboxRoot(), ...folder.map((x) => safeName(x, 'colleague')))
  await mkdir(dir, { recursive: true })
  const name = safeName(f.name)
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  let path = join(dir, name)
  for (let i = 2; existsSync(path); i++) path = join(dir, `${stem} (${i})${ext}`)
  await writeFile(path, Buffer.from(f.data, 'base64'), { flag: 'wx' })
  return { name: basename(path), size: f.size, path }
}

/** Shows a file in Finder (Explorer, or the folder on Linux). Only existing files. */
export async function reveal(path: string): Promise<void> {
  const p = resolve(path)
  if (!existsSync(p)) throw new Error('That file is no longer there.')
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', ['-R', p]]
      : process.platform === 'win32'
        ? ['explorer', [`/select,${p}`]]
        : ['xdg-open', [dirname(p)]]
  await new Promise<void>((ok, fail) => execFile(cmd, args as string[], (e) => (e && process.platform !== 'win32' ? fail(e) : ok())))
}

export const insideInbox = (p: string) => resolve(p).startsWith(inboxRoot() + sep)
