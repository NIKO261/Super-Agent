import { baseName, joinPath, normalizePath, parentPath } from '../lib/paths'
import type { SearchQuery } from '../search/match'
import { SEARCH_LIMITS, type SearchReport } from '../search/report'
import { byteLength, scanFiles } from '../search/scan'
import { FILE_INDEX_LIMIT, isSkippedPath } from '../search/skip'
import { absoluteWorkspacePath, pathInsideRoot, REVEAL_DESKTOP_ONLY } from './locate'
import type { ContentQuery, DirEntry, ExecResult, ListedFiles, LocatedPath, Workspace } from './types'

export class MemoryWorkspace implements Workspace {
  label: string
  root = ''
  private files = new Map<string, string>()
  private dirs = new Set<string>([''])

  constructor(files: Record<string, string>, label = 'lumen') {
    this.label = label
    for (const [path, content] of Object.entries(files)) {
      const key = normalizePath(path)
      this.ensureDir(parentPath(key))
      this.files.set(key, content)
    }
  }

  snapshot(): Record<string, string> {
    return Object.fromEntries(this.files)
  }

  async list(dir: string): Promise<DirEntry[]> {
    const key = normalizePath(dir)
    if (key && !this.dirs.has(key)) throw new Error(`not found ${key}`)
    return this.children(key)
  }

  async listAll(): Promise<DirEntry[]> {
    return (await this.listFiles()).files
  }

  async listFiles(): Promise<ListedFiles> {
    const files: DirEntry[] = []
    for (const [path, content] of this.files) {
      if (isSkippedPath(path)) continue
      files.push({ name: baseName(path), path, kind: 'file', bytes: content.length })
    }
    files.sort((a, b) => a.path.localeCompare(b.path))
    const truncated = files.length > FILE_INDEX_LIMIT
    return { files: truncated ? files.slice(0, FILE_INDEX_LIMIT) : files, truncated, limit: FILE_INDEX_LIMIT, unreadable: 0 }
  }

  async searchContent(query: ContentQuery, signal: AbortSignal): Promise<SearchReport> {
    const exclude = new Set(query.exclude)
    const sorted = [...this.files.entries()].filter(([path]) => !exclude.has(path) && !isSkippedPath(path))
    sorted.sort((a, b) => a[0].localeCompare(b[0]))
    const files: { path: string; text: string; bytes: number }[] = []
    let truncatedFiles = false
    for (const [path, content] of sorted) {
      if (files.length >= query.maxFiles) {
        truncatedFiles = true
        break
      }
      files.push({ path, text: content, bytes: byteLength(content) })
    }
    return scanFiles({
      files,
      query: toQuery(query),
      signal,
      limits: {
        maxMatches: query.maxMatches,
        maxFiles: query.maxFiles,
        maxFileBytes: query.maxFileBytes,
        maxMillis: query.maxMillis,
        yieldEvery: SEARCH_LIMITS.yieldEvery,
      },
      listTruncated: truncatedFiles,
    })
  }

  async read(path: string): Promise<string> {
    const key = normalizePath(path)
    const content = this.files.get(key)
    if (content === undefined) throw new Error(`not found ${key}`)
    return content
  }

  async exists(path: string): Promise<boolean> {
    const key = normalizePath(path)
    if (!key) return true
    return this.files.has(key) || this.dirs.has(key)
  }

  /** Fails when the path is already a file or a directory. Does not replace those bytes. */
  async createFile(path: string, content: string): Promise<void> {
    const key = normalizePath(path)
    if (!key) throw new Error('bad path')
    if (this.files.has(key) || this.dirs.has(key)) throw new Error('exists')
    this.ensureDir(parentPath(key))
    if (this.files.has(key) || this.dirs.has(key)) throw new Error('exists')
    this.files.set(key, content)
  }

  /** Replaces an existing file. Saves, the agent, and Ax rely on that. */
  async write(path: string, content: string): Promise<void> {
    const key = normalizePath(path)
    if (!key) throw new Error('bad path')
    this.ensureDir(parentPath(key))
    this.files.set(key, content)
  }

  async remove(path: string): Promise<void> {
    const key = normalizePath(path)
    if (!key) throw new Error('bad path')
    const file = this.files.delete(key)
    const nested = [...this.files.keys()].filter((item) => item.startsWith(`${key}/`))
    for (const item of nested) this.files.delete(item)
    const dirHit = this.dirs.has(key)
    for (const dir of [...this.dirs]) {
      if (dir === key || dir.startsWith(`${key}/`)) this.dirs.delete(dir)
    }
    if (!file && nested.length === 0 && !dirHit) throw new Error(`not found ${key}`)
  }

  async rename(from: string, to: string): Promise<void> {
    const source = normalizePath(from)
    const target = normalizePath(to)
    if (!source || !target) throw new Error('bad path')
    if (source === target) return
    const keys = [...this.files.keys()].filter((item) => item === source || item.startsWith(`${source}/`))
    const dirs = [...this.dirs].filter((item) => item === source || item.startsWith(`${source}/`))
    if (keys.length === 0 && dirs.length === 0) throw new Error(`not found ${source}`)
    if (this.files.has(target) || this.dirs.has(target)) throw new Error('exists')
    const moving = new Set(keys)
    const nextKeys = keys.map((key) => target + key.slice(source.length))
    if (nextKeys.some((key) => !moving.has(key) && this.files.has(key))) throw new Error('exists')
    for (const key of keys) {
      const next = target + key.slice(source.length)
      this.files.set(next, this.files.get(key) ?? '')
      if (next !== key) this.files.delete(key)
      this.ensureDir(parentPath(next))
    }
    for (const dir of dirs) {
      if (dir === '') continue
      this.dirs.delete(dir)
      this.dirs.add(target + dir.slice(source.length))
    }
  }

  async mkdir(path: string): Promise<void> {
    const key = normalizePath(path)
    if (!key) throw new Error('bad path')
    if (this.files.has(key) || this.dirs.has(key)) throw new Error('exists')
    this.ensureDir(key)
  }

  async locate(path: string): Promise<LocatedPath> {
    const relative = normalizePath(path)
    if (!relative) throw new Error('bad path')
    const kind = this.files.has(relative) ? 'file' : this.dirs.has(relative) ? 'dir' : null
    if (!kind) throw new Error(`not found ${relative}`)
    const absolute = absoluteWorkspacePath(this.root, relative)
    if (!pathInsideRoot(this.root, absolute)) throw new Error('escapes workspace')
    return { absolute, relative, kind, root: this.root }
  }

  async reveal(_path: string): Promise<void> {
    throw new Error(REVEAL_DESKTOP_ONLY)
  }

  async exec(_command: string, signal: AbortSignal): Promise<ExecResult> {
    if (signal.aborted) return { code: 1, output: 'aborted' }
    return {
      code: 127,
      output: 'ps needs the Windows app',
    }
  }

  private ensureDir(path: string) {
    this.dirs.add('')
    if (!path) return
    const parts = path.split('/')
    let current = ''
    for (const part of parts) {
      current = current ? `${current}/${part}` : part
      this.dirs.add(current)
    }
  }

  private children(dir: string): DirEntry[] {
    const prefix = dir ? `${dir}/` : ''
    const rows = new Map<string, DirEntry>()
    for (const entry of this.dirs) {
      if (!entry.startsWith(prefix) || entry === dir) continue
      const rest = entry.slice(prefix.length)
      if (!rest || rest.includes('/')) continue
      rows.set(rest, { name: rest, path: entry, kind: 'dir', bytes: 0 })
    }
    for (const [file, content] of this.files) {
      if (!file.startsWith(prefix)) continue
      const rest = file.slice(prefix.length)
      if (!rest || rest.includes('/')) continue
      rows.set(rest, { name: rest, path: file, kind: 'file', bytes: content.length })
    }
    return [...rows.values()].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
  }
}

export function resolveInput(cwd: string, input: string): string {
  return joinPath(cwd, input)
}

function toQuery(query: ContentQuery): SearchQuery {
  return { text: query.pattern, caseSensitive: query.caseSensitive, wholeWord: query.wholeWord, regex: query.regex }
}
