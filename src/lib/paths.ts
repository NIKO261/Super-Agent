export function normalizePath(input: string): string {
  const parts: string[] = []
  for (const raw of input.replaceAll('\\', '/').split('/')) {
    if (!raw || raw === '.') continue
    if (raw === '..') {
      if (parts.length === 0) throw new Error('escapes workspace')
      parts.pop()
      continue
    }
    if (raw.includes('\0') || raw.includes(':')) throw new Error('bad path')
    parts.push(raw)
  }
  return parts.join('/')
}

export function joinPath(cwd: string, input: string): string {
  if (!input) return normalizePath(cwd)
  if (input === '/') return ''
  if (input.startsWith('/')) return normalizePath(input.slice(1))
  return normalizePath(cwd ? `${cwd}/${input}` : input)
}

export function parentPath(path: string): string {
  const index = path.lastIndexOf('/')
  return index < 0 ? '' : path.slice(0, index)
}

export function baseName(path: string): string {
  const index = path.lastIndexOf('/')
  return index < 0 ? path : path.slice(index + 1)
}

export function matchGlob(path: string, pattern: string): boolean {
  if (pattern.startsWith('**/')) {
    const rest = pattern.slice(3)
    if (matchOne(path, rest) || matchOne(path, pattern)) return true
    return false
  }
  return matchOne(path, pattern)
}

function matchOne(path: string, pattern: string): boolean {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\uE000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\uE000/g, '.*')
  return new RegExp(`^${source}$`).test(path)
}
