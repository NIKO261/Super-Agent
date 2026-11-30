import { matchGlob } from '../lib/paths'
import { joinPath } from '../lib/paths'
import type { DirEntry } from '../workspace/types'
import { AX_HELP } from './help'
import { AxError, parseAx, type Statement } from './parse'
import { AX_LIMITS, clipBlock, clipFailedPs, clipLine, splitLines, toCrlf, usesCrlf } from './text'

/**
 * One change the agent made. `before`/`after` are the file contents so the UI can show a diff.
 * The optional flags tell undo how to put things back: a created file is removed, a deleted
 * file is rewritten, a moved path is moved back.
 */
export type EditRecord = {
  path: string
  before: string
  after: string
  created?: boolean
  deleted?: boolean
  movedFrom?: string
}

export type AxIo = {
  list(dir: string): Promise<DirEntry[]>
  listAll(): Promise<DirEntry[]>
  read(path: string): Promise<string>
  write(path: string, content: string): Promise<void>
  remove(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  mkdir(path: string): Promise<void>
  exec(command: string, signal: AbortSignal): Promise<{ code: number; output: string }>
}

export type AxRun = {
  ok: boolean
  output: string
  cwd: string
  edits: EditRecord[]
}

export async function runAx(script: string, io: AxIo, cwd = '', signal: AbortSignal = new AbortController().signal): Promise<AxRun> {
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
    if (signal.aborted) {
      chunks.push('! aborted')
      return { ok: false, output: chunks.join('\n'), cwd: current, edits }
    }
    try {
      const step = await runStatement(statement, io, current, signal)
      current = step.cwd
      if (step.edit) edits.push(step.edit)
      if (step.edits) edits.push(...step.edits)
      if (step.text) chunks.push(step.text)
    } catch (error) {
      chunks.push(signal.aborted ? '! aborted' : bang(error))
      return { ok: false, output: chunks.join('\n'), cwd: current, edits }
    }
  }
  return { ok: true, output: chunks.join('\n'), cwd: current, edits }
}

type Step = { text: string; cwd: string; edit?: EditRecord; edits?: EditRecord[] }

const MAX_TRACKED_DELETES = 200

async function runStatement(statement: Statement, io: AxIo, cwd: string, signal: AbortSignal): Promise<Step> {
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
    case 'tree': {
      const budget: TreeBudget = { left: AX_LIMITS.tree, omitted: 0 }
      const lines = await tree(io, statement.path ? joinPath(cwd, statement.path) : cwd, statement.depth ?? 2, '', budget)
      if (budget.omitted > 0) lines.push(`# +${budget.omitted}`)
      return { text: lines.join('\n') || '# empty', cwd }
    }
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
      if (!path) throw new AxError('rm needs a path')
      const edits = await snapshotForDelete(io, path)
      await io.remove(path)
      return { text: `ok ${path}`, cwd, edits }
    }
    case 'mv': {
      const from = joinPath(cwd, statement.from)
      const to = joinPath(cwd, statement.to)
      if (!from || !to) throw new AxError('mv needs paths')
      await io.rename(from, to)
      return { text: `ok ${to}`, cwd, edit: { path: to, before: '', after: '', movedFrom: from } }
    }
    case 'cp': {
      const from = joinPath(cwd, statement.from)
      const to = joinPath(cwd, statement.to)
      const content = await io.read(from)
      const existing = await readIfExists(io, to)
      await io.write(to, content)
      return { text: `ok ${to}`, cwd, edit: { path: to, before: existing ?? '', after: content, created: existing === null } }
    }
    case 'write': {
      const path = joinPath(cwd, statement.path)
      if (!path) throw new AxError('write needs a path')
      const existing = await readIfExists(io, path)
      const before = existing ?? ''
      const after = existing !== null && usesCrlf(before) && !statement.content.includes('\r') ? toCrlf(statement.content) : statement.content
      await io.write(path, after)
      return { text: `ok ${path}`, cwd, edit: { path, before, after, created: existing === null } }
    }
    case 'rp': {
      const path = joinPath(cwd, statement.path)
      const before = await io.read(path)
      const after = replaceOnce(before, statement.old, statement.next)
      await io.write(path, after)
      return { text: `ok ${path}`, cwd, edit: { path, before, after } }
    }
    case 'ps': {
      const result = await io.exec(statement.command, signal)
      if (signal.aborted) throw new AxError('aborted')
      // Exit 0 stays head+tail. A non-zero exit also keeps failure lines from the omitted middle.
      const output =
        result.code === 0
          ? clipBlock(result.output, AX_LIMITS.psLines, AX_LIMITS.psChars)
          : clipFailedPs(result.output, AX_LIMITS.psLines, AX_LIMITS.psChars)
      if (result.code !== 0) throw new AxError([output, `exit ${result.code}`].filter(Boolean).join('\n'))
      return { text: output, cwd }
    }
    default:
      throw new AxError('unknown')
  }
}

async function readIfExists(io: AxIo, path: string): Promise<string | null> {
  try {
    return await io.read(path)
  } catch {
    return null
  }
}

/** Remember what `rm` is about to delete so a turn can be undone. Binary or unreadable files are skipped. */
async function snapshotForDelete(io: AxIo, path: string): Promise<EditRecord[]> {
  const single = await readIfExists(io, path)
  if (single !== null) return [{ path, before: single, after: '', deleted: true }]
  const all = await io.listAll().catch(() => [] as DirEntry[])
  const edits: EditRecord[] = []
  for (const file of all) {
    if (!file.path.startsWith(`${path}/`)) continue
    if (edits.length >= MAX_TRACKED_DELETES) break
    const content = await readIfExists(io, file.path)
    if (content !== null) edits.push({ path: file.path, before: content, after: '', deleted: true })
  }
  return edits
}

// A long hit list stays one line: a short head, # +N hidden line numbers, and a short tail.
const RP_LINE_LIST = 12

function replaceOnce(content: string, oldText: string, next: string): string {
  if (oldText.length === 0) throw new AxError('rp matched >1')
  const exact = matchSpans(content, oldText)
  if (exact.length > 1) throw new AxError(manyError(content, exact))
  if (exact.length === 1) {
    const at = exact[0] ?? 0
    return content.slice(0, at) + next + content.slice(at + oldText.length)
  }
  // Windows files usually use CRLF while the agent writes LF. Retry in the file's own line endings.
  if (usesCrlf(content)) {
    const oldCrlf = toCrlf(oldText)
    const hit = matchSpans(content, oldCrlf)
    if (hit.length > 1) throw new AxError(manyError(content, hit))
    if (hit.length === 1) {
      const at = hit[0] ?? 0
      return content.slice(0, at) + toCrlf(next) + content.slice(at + oldCrlf.length)
    }
  }
  const searched = usesCrlf(content) ? toCrlf(oldText) : oldText
  throw new AxError(missError(content, searched))
}

/** Non-overlapping exact spans, same advance as a single second-match check. */
function matchSpans(content: string, needle: string): number[] {
  const spans: number[] = []
  let from = 0
  while (from <= content.length) {
    const at = content.indexOf(needle, from)
    if (at < 0) break
    spans.push(at)
    from = at + needle.length
  }
  return spans
}

function manyError(content: string, spans: readonly number[]): string {
  return `rp matched >1 ${formatLocations(lineNumbers(content, spans))}`
}

function missError(content: string, needle: string): string {
  const lines = firstLineHits(content, needle)
  if (lines.length === 0) return 'rp no match'
  return `rp no match ${formatLocations(lines)}`
}

function formatLocations(lines: readonly number[]): string {
  return `(${lines.length}) ${formatLineList(lines)}`
}

function formatLineList(lines: readonly number[]): string {
  if (lines.length <= RP_LINE_LIST) return lines.join(', ')
  const tail = Math.ceil(RP_LINE_LIST / 2)
  const head = RP_LINE_LIST - tail
  const hidden = lines.length - RP_LINE_LIST
  return [...lines.slice(0, head), `# +${hidden}`, ...lines.slice(lines.length - tail)].join(', ')
}

/** 1-based line of each offset. A `\n` starts the next line, matching `splitLines`. */
function lineNumbers(content: string, offsets: readonly number[]): number[] {
  const lines: number[] = []
  let line = 1
  let cursor = 0
  for (const offset of offsets) {
    while (cursor < offset) {
      if (content[cursor] === '\n') line += 1
      cursor += 1
    }
    lines.push(line)
  }
  return lines
}

function firstLineHits(content: string, needle: string): number[] {
  const line = splitLines(needle).find((part) => part !== '')
  if (line === undefined) return []
  const hits: number[] = []
  const lines = splitLines(content)
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index] === line) hits.push(index + 1)
  }
  return hits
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

type TreeBudget = { left: number; omitted: number }

async function tree(io: AxIo, dir: string, depth: number, indent = '', budget: TreeBudget = { left: AX_LIMITS.tree, omitted: 0 }): Promise<string[]> {
  // Reaching the requested depth is not truncation. A spent entry budget still walks, only to count what was not printed.
  if (depth < 1) return []
  const items = await io.list(dir)
  const lines: string[] = []
  for (const item of items) {
    if (budget.left <= 0) budget.omitted += 1
    else {
      budget.left -= 1
      lines.push(item.kind === 'dir' ? `${indent}d ${item.path}` : `${indent}f ${item.path} ${item.bytes}`)
    }
    if (item.kind === 'dir' && depth > 1) lines.push(...(await tree(io, item.path, depth - 1, `${indent}  `, budget)))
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
  const last = Math.min(to, lines.length)
  if (last - from + 1 <= AX_LIMITS.cat) return `@ ${path} ${from}:${last}/${lines.length}\n${catLines(lines, from, last)}`
  // Same split as clipBlock: the tail takes the extra line when the cap is odd. # +N is lines omitted between the two spans.
  const tailCount = Math.ceil(AX_LIMITS.cat / 2)
  const headCount = AX_LIMITS.cat - tailCount
  const headEnd = from + headCount - 1
  const tailStart = last - tailCount + 1
  const header = `@ ${path} ${from}:${headEnd},${tailStart}:${last}/${lines.length}`
  return `${header}\n${catLines(lines, from, headEnd)}\n# +${tailStart - headEnd - 1}\n${catLines(lines, tailStart, last)}`
}

function catLines(lines: string[], start: number, end: number): string {
  return lines
    .slice(start - 1, end)
    .map((line, index) => `${start + index}|${clipLine(line)}`)
    .join('\n')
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

const RG_MAX_BYTES = 1_000_000

async function rg(io: AxIo, cwd: string, pattern: string, regex: boolean, path?: string): Promise<string> {
  if (!pattern) throw new AxError('empty pattern')
  let source: RegExp
  try {
    source = new RegExp(regex ? pattern : escapeRegExp(pattern), 'g')
  } catch {
    throw new AxError('bad regex')
  }
  const files = await filesFor(io, cwd, path)
  // Same split as cat / clipBlock: the tail takes the extra hit when the cap is odd. # +N is hits omitted between the two spans.
  const cap = AX_LIMITS.rg
  const tailCount = Math.ceil(cap / 2)
  const headCount = cap - tailCount
  const head: string[] = []
  const tail: string[] = []
  let total = 0
  let skipped = 0
  for (const file of files) {
    if (file.bytes > RG_MAX_BYTES) {
      skipped += 1
      continue
    }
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
      total += 1
      const hit = `${file.path}:${index + 1}:${clipLine(lines[index] ?? '')}`
      if (head.length < headCount) head.push(hit)
      else {
        tail.push(hit)
        if (tail.length > tailCount) tail.shift()
      }
    }
  }
  const hits: string[] = []
  if (total === 0) hits.push('# none')
  else if (total <= cap) hits.push(...head, ...tail)
  else hits.push(...head, `# +${total - cap}`, ...tail)
  if (skipped > 0) hits.push(`# skipped ${skipped} large`)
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

/** `Error.message`, or a string rejection such as Tauri's `timeout`. */
function bang(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const text = message || 'error'
  return text.startsWith('!') ? text : `! ${text}`
}
