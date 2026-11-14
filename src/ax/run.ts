import { matchGlob } from '../lib/paths'
import { joinPath } from '../lib/paths'
import type { DirEntry } from '../workspace/types'
import { AX_HELP } from './help'
import { AxError, parseAx, type Statement } from './parse'
import { AX_LIMITS, clipBlock, clipLine, splitLines } from './text'

export type EditRecord = {
  path: string
  before: string
  after: string
}

export type AxIo = {
  list(dir: string): Promise<DirEntry[]>
  listAll(): Promise<DirEntry[]>
  read(path: string): Promise<string>
  write(path: string, content: string): Promise<void>
  remove(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  mkdir(path: string): Promise<void>
  exec(command: string): Promise<{ code: number; output: string }>
}

export type AxRun = {
  ok: boolean
  output: string
  cwd: string
  edits: EditRecord[]
}

export async function runAx(script: string, io: AxIo, cwd = ''): Promise<AxRun> {
  let statements: Statement[]
  try {
    statements = parseAx(script)
  } catch (error) {
    return { ok: false, output: bang(error), cwd, edits: [] }
  }
  const chunks: string[] = []
  const edits: EditRecord[] = []
  let current = cwd
  for (const statement of statements) {
    try {
      const step = await runStatement(statement, io, current)
      current = step.cwd
      if (step.edit) edits.push(step.edit)
      if (step.text) chunks.push(step.text)
    } catch (error) {
      chunks.push(bang(error))
      return { ok: false, output: chunks.join('\n'), cwd: current, edits }
    }
  }
  return { ok: true, output: chunks.join('\n'), cwd: current, edits }
}

async function runStatement(
  statement: Statement,
  io: AxIo,
  cwd: string,
): Promise<{ text: string; cwd: string; edit?: EditRecord }> {
  switch (statement.op) {
    case 'help':
      return { text: AX_HELP, cwd }
    case 'pwd':
      return { text: cwd || '/', cwd }
    case 'cd': {
      const next = joinPath(cwd, statement.path)
      if (next) {
        const listing = await io.list(next).catch(() => null)
        if (!listing) throw new AxError(`not a directory ${next}`)
      }
      return { text: '', cwd: next }
    }
    case 'ls':
      return { text: await ls(io, cwd, statement.path), cwd }
    case 'tree':
      const lines = await tree(io, statement.path ? joinPath(cwd, statement.path) : cwd, statement.depth ?? 2)
      return { text: lines.join('\n') || '# empty', cwd }
    case 'cat':
      return { text: await cat(io, joinPath(cwd, statement.path), statement.start, statement.end), cwd }
    case 'stat':
      return { text: await stat(io, joinPath(cwd, statement.path)), cwd }
    case 'rg':
      return { text: await rg(io, cwd, statement.pattern, statement.regex, statement.path), cwd }
    case 'mkdir': {
      const path = joinPath(cwd, statement.path)
      await io.mkdir(path)
      return { text: `ok ${path}`, cwd }
    }
    case 'rm': {
      const path = joinPath(cwd, statement.path)
      await io.remove(path)
      return { text: `ok ${path}`, cwd }
    }
    case 'mv': {
      const from = joinPath(cwd, statement.from)
      const to = joinPath(cwd, statement.to)
      await io.rename(from, to)
      return { text: `ok ${to}`, cwd }
    }
    case 'write': {
      const path = joinPath(cwd, statement.path)
      const before = await io.read(path).catch(() => '')
      await io.write(path, statement.content)
      return { text: `ok ${path}`, cwd, edit: { path, before, after: statement.content } }
    }
    case 'rp': {
      const path = joinPath(cwd, statement.path)
      const before = await io.read(path)
      const after = replaceOnce(before, statement.old, statement.next)
      await io.write(path, after)
      return { text: `ok ${path}`, cwd, edit: { path, before, after } }
    }
    case 'ps': {
      const result = await io.exec(statement.command)
      const output = clipBlock(result.output, AX_LIMITS.psLines, AX_LIMITS.psChars)
      if (result.code !== 0) throw new AxError([output, `exit ${result.code}`].filter(Boolean).join('\n'))
      return { text: output, cwd }
    }
    default:
      throw new AxError('unknown')
  }
}

function replaceOnce(content: string, oldText: string, next: string): string {
  const first = content.indexOf(oldText)
  if (first < 0) throw new AxError('rp no match')
  const second = content.indexOf(oldText, first + oldText.length)
  if (second >= 0) throw new AxError('rp matched >1')
  return content.slice(0, first) + next + content.slice(first + oldText.length)
}

async function ls(io: AxIo, cwd: string, path: string | undefined): Promise<string> {
  if (path && /[*?]/.test(path)) {
    const files = await io.listAll()
    const rows = files.filter((file) => matchGlob(file.path, path)).slice(0, AX_LIMITS.ls)
    if (rows.length === 0) return '# none'
    const more = files.filter((file) => matchGlob(file.path, path)).length - rows.length
    return formatEntries(rows, more)
  }
  const dir = path ? joinPath(cwd, path) : cwd
  const items = await io.list(dir)
  return formatEntries(items.slice(0, AX_LIMITS.ls), Math.max(0, items.length - AX_LIMITS.ls))
}

function formatEntries(items: DirEntry[], more: number): string {
  if (items.length === 0) return '# empty'
  const lines = items.map((item) => (item.kind === 'dir' ? `d ${item.path}` : `f ${item.path} ${item.bytes}`))
  if (more > 0) lines.push(`# +${more}`)
  return lines.join('\n')
}

async function tree(io: AxIo, dir: string, depth: number, indent = '', budget = { left: AX_LIMITS.tree }): Promise<string[]> {
  if (depth < 1 || budget.left <= 0) return []
  const items = await io.list(dir)
  const lines: string[] = []
  for (const item of items) {
    if (budget.left <= 0) break
    budget.left -= 1
    lines.push(item.kind === 'dir' ? `${indent}d ${item.path}` : `${indent}f ${item.path} ${item.bytes}`)
    if (item.kind === 'dir' && depth > 1) {
      lines.push(...(await tree(io, item.path, depth - 1, `${indent}  `, budget)))
    }
  }
  return lines
}

async function cat(io: AxIo, path: string, start?: number, end?: number): Promise<string> {
  const content = await io.read(path)
  if (content.includes('\0')) throw new AxError(`binary ${path}`)
  const lines = splitLines(content)
  if (lines.length === 0) return `@ ${path} 0L`
  const from = start ?? 1
  const to = end ?? lines.length
  if (from > lines.length) throw new AxError(`eof ${path} ${lines.length}L`)
  const capped = Math.min(to, from + AX_LIMITS.cat - 1, lines.length)
  const body = lines
    .slice(from - 1, capped)
    .map((line, index) => `${from + index}|${clipLine(line)}`)
    .join('\n')
  const header = `@ ${path} ${from}:${capped}/${lines.length}`
  const more = Math.min(to, lines.length) - capped
  return more > 0 ? `${header}\n${body}\n# +${more}` : `${header}\n${body}`
}

async function stat(io: AxIo, path: string): Promise<string> {
  try {
    const content = await io.read(path)
    return `f ${path} ${content.length}b ${splitLines(content).length}L`
  } catch {
    const items = await io.list(path)
    return `d ${path || '/'} ${items.length}`
  }
}

async function rg(io: AxIo, cwd: string, pattern: string, regex: boolean, path?: string): Promise<string> {
  if (!pattern) throw new AxError('empty pattern')
  let source: RegExp
  try {
    source = new RegExp(regex ? pattern : escapeRegExp(pattern), 'g')
  } catch {
    throw new AxError('bad regex')
  }
  const files = await filesFor(io, cwd, path)
  const hits: string[] = []
  let hidden = 0
  for (const file of files) {
    if (file.bytes > 200_000) continue
    let content = ''
    try {
      content = await io.read(file.path)
    } catch {
      continue
    }
    if (content.includes('\0')) continue
    const lines = splitLines(content)
    for (let index = 0; index < lines.length; index += 1) {
      source.lastIndex = 0
      if (!source.test(lines[index] ?? '')) continue
      if (hits.length >= AX_LIMITS.rg) hidden += 1
      else hits.push(`${file.path}:${index + 1}:${clipLine(lines[index] ?? '')}`)
    }
  }
  if (hits.length === 0) return '# none'
  if (hidden > 0) hits.push(`# +${hidden}`)
  return hits.join('\n')
}

async function filesFor(io: AxIo, cwd: string, path?: string): Promise<DirEntry[]> {
  const all = await io.listAll()
  if (!path) return all
  if (/[*?]/.test(path)) return all.filter((file) => matchGlob(file.path, path))
  const target = joinPath(cwd, path)
  const exact = all.filter((file) => file.path === target)
  if (exact.length > 0) return exact
  const nested = all.filter((file) => file.path.startsWith(`${target}/`))
  if (nested.length > 0) return nested
  throw new AxError(`not found ${target}`)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function bang(error: unknown): string {
  const message = error instanceof Error ? error.message : 'error'
  return message.startsWith('!') ? message : `! ${message}`
}
