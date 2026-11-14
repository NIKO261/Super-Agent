export function completeLine(line: string, paths: readonly string[]): { line: string; matches: string[] } {
  const match = /^(.*?)(\S*)$/.exec(line)
  const head = match?.[1] ?? ''
  const token = match?.[2] ?? ''
  if (!token) return { line, matches: [] }
  const ranked = paths.filter((path) => {
    const base = path.split('/').pop() ?? path
    return path.startsWith(token) || base.startsWith(token)
  })
  if (ranked.length === 0) return { line, matches: [] }
  if (ranked.length === 1) return { line: `${head}${ranked[0]} `, matches: ranked }
  const shared = commonPrefix(ranked.map((path) => (path.startsWith(token) ? path : (path.split('/').pop() ?? path))))
  if (shared.length > token.length) return { line: `${head}${shared}`, matches: ranked }
  return { line, matches: ranked.slice(0, 20) }
}

function commonPrefix(values: string[]): string {
  if (values.length === 0) return ''
  let prefix = values[0] ?? ''
  for (const value of values.slice(1)) {
    while (prefix && !value.startsWith(prefix)) prefix = prefix.slice(0, -1)
  }
  return prefix
}
