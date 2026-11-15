export class AxError extends Error {}

export type Statement =
  | { op: 'ls'; path?: string }
  | { op: 'tree'; path?: string; depth?: number }
  | { op: 'cat'; path: string; start?: number; end?: number }
  | { op: 'rg'; pattern: string; regex: boolean; path?: string }
  | { op: 'stat'; path: string }
  | { op: 'cd'; path: string }
  | { op: 'pwd' }
  | { op: 'mkdir'; path: string }
  | { op: 'rm'; path: string }
  | { op: 'mv'; from: string; to: string }
  | { op: 'cp'; from: string; to: string }
  | { op: 'write'; path: string; content: string }
  | { op: 'rp'; path: string; old: string; next: string }
  | { op: 'ps'; command: string }
  | { op: 'help' }

export function tokenize(line: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (ch === ' ' || ch === '\t') {
      i += 1
      continue
    }
    if (ch === '"') {
      let j = i + 1
      let value = ''
      while (j < line.length) {
        if (line[j] === '\\' && j + 1 < line.length) {
          value += line[j + 1]
          j += 2
          continue
        }
        if (line[j] === '"') break
        value += line[j]
        j += 1
      }
      if (line[j] !== '"') throw new AxError('unclosed quote')
      out.push(value)
      i = j + 1
      continue
    }
    let j = i
    while (j < line.length && line[j] !== ' ' && line[j] !== '\t') j += 1
    out.push(line.slice(i, j))
    i = j
  }
  return out
}

export function opensBody(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return false
  try {
    const [op] = tokenize(trimmed)
    return op === 'write' || op === 'rp'
  } catch {
    return false
  }
}

export function parseAx(script: string): Statement[] {
  const lines = script.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n')
  const statements: Statement[] = []
  // Models copy the old manual's <lines> wrapper and never send the period closer.
  // Accept that shape only when the script actually ends on </lines>, so a real file
  // that contains those lines and is closed with "." stays intact.
  const allowTagClose = endsWith(lines, '</lines>')
  let index = 0
  while (index < lines.length) {
    const raw = lines[index] ?? ''
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      index += 1
      continue
    }
    if (trimmed.startsWith('!') || trimmed.startsWith('ps ') || trimmed === 'ps') {
      const command = trimmed.startsWith('!') ? trimmed.slice(1).trim() : trimmed.slice(2).trim()
      if (!command) throw new AxError('ps needs a command')
      statements.push({ op: 'ps', command })
      index += 1
      continue
    }
    const tokens = tokenize(trimmed)
    const op = tokens[0]
    if (!op) throw new AxError('empty command')
    if (op === 'write' || op === 'rp') {
      const path = required(tokens, 1, op)
      const body: string[] = []
      index += 1
      let closed = false
      let viaTag = false
      while (index < lines.length) {
        const bodyLine = lines[index] ?? ''
        if (bodyLine === '.') {
          index += 1
          closed = true
          break
        }
        if (op === 'write' && allowTagClose && bodyLine.trim() === '</lines>') {
          index += 1
          closed = true
          viaTag = true
          break
        }
        index += 1
        body.push(bodyLine)
      }
      if (!closed) {
        const usedTag = body.some((line) => line.trim() === '<lines>' || line.trim() === '</lines>')
        throw new AxError(usedTag ? `unclosed ${op}: end the body with a line that is only .` : `unclosed ${op}`)
      }
      if (viaTag && body[0]?.trim() === '<lines>') body.shift()
      if (op === 'write') {
        statements.push({ op, path, content: finishFile(body) })
      } else {
        const cut = body.indexOf('~')
        if (cut < 0) throw new AxError('rp needs ~')
        const old = body.slice(0, cut).join('\n')
        const next = body.slice(cut + 1).join('\n')
        if (!old) throw new AxError('rp empty old')
        statements.push({ op, path, old, next })
      }
      continue
    }
    statements.push(parseSimple(op, tokens))
    index += 1
  }
  return statements
}

function parseSimple(op: string, tokens: string[]): Statement {
  switch (op) {
    case 'ls':
      return { op, path: tokens[1] }
    case 'tree':
      return { op, path: tokens[1] && !/^\d+$/.test(tokens[1]) ? tokens[1] : undefined, depth: depthOf(tokens) }
    case 'cat': {
      const path = required(tokens, 1, op)
      const range = tokens[2] ? parseRange(tokens[2]) : {}
      return { op, path, ...range }
    }
    case 'rg': {
      const raw = required(tokens, 1, op)
      const regex = raw.length > 2 && raw.startsWith('/') && raw.endsWith('/')
      return { op, pattern: regex ? raw.slice(1, -1) : raw, regex, path: tokens[2] }
    }
    case 'stat':
    case 'cd':
    case 'mkdir':
    case 'rm':
      return { op, path: required(tokens, 1, op) }
    case 'pwd':
    case 'help':
      return { op }
    case 'mv':
    case 'cp':
      return { op, from: required(tokens, 1, op), to: required(tokens, 2, op) }
    default:
      if (op.includes('<') && op.includes('>')) {
        throw new AxError(`${op} is not a command. End write or rp with a line that is only .`)
      }
      throw new AxError(`unknown ${op}`)
  }
}

function endsWith(lines: string[], token: string): boolean {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = (lines[index] ?? '').trim()
    if (!trimmed) continue
    return trimmed === token
  }
  return false
}

function required(tokens: string[], index: number, op: string): string {
  const value = tokens[index]
  if (!value) throw new AxError(`${op} needs args`)
  return value
}

function depthOf(tokens: string[]): number | undefined {
  const last = tokens[tokens.length - 1]
  if (!last || !/^\d+$/.test(last) || tokens.length < 2) return undefined
  return Number(last)
}

function parseRange(token: string): { start: number; end: number } {
  const one = /^(\d+)$/.exec(token)
  if (one) {
    const line = Number(one[1])
    if (line < 1) throw new AxError('bad range')
    return { start: line, end: line }
  }
  const pair = /^(\d+):(\d+)$/.exec(token)
  if (!pair) throw new AxError('bad range')
  const start = Number(pair[1])
  const end = Number(pair[2])
  if (start < 1 || end < start) throw new AxError('bad range')
  return { start, end }
}

function finishFile(lines: string[]): string {
  const text = lines.join('\n')
  return text.endsWith('\n') || text.length === 0 ? text : `${text}\n`
}
