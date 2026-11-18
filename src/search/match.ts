export type SearchQuery = {
  text: string
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
}

export type LineHit = { column: number; length: number }

/**
 * Line search used by Find in Files.
 * Regular expressions are JavaScript `RegExp` (no `s` flag): `.` does not cross lines.
 * Whole word uses ASCII `\b` (letters, digits, underscore). CJK has no such boundary.
 */
export function compileQuery(query: SearchQuery): { find: (line: string) => LineHit[] } | { error: string } {
  if (!query.text) return { error: 'empty' }
  const body = query.regex ? query.text : escapeRegExp(query.text)
  const source = query.wholeWord ? `\\b(?:${body})\\b` : body
  let re: RegExp
  try {
    re = new RegExp(source, query.caseSensitive ? 'g' : 'gi')
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'bad regex' }
  }
  return { find: (line) => collectHits(line, re) }
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function collectHits(line: string, re: RegExp): LineHit[] {
  const hits: LineHit[] = []
  re.lastIndex = 0
  let guard = 0
  while (guard <= line.length) {
    guard += 1
    const match = re.exec(line)
    if (!match) break
    if (match[0].length === 0) {
      re.lastIndex = match.index + 1
      continue
    }
    hits.push({ column: match.index + 1, length: match[0].length })
    if (re.lastIndex === match.index) re.lastIndex += 1
  }
  return hits
}
