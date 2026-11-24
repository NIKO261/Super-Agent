export const AX_LIMITS = {
  ls: 200,
  cat: 160,
  rg: 40,
  line: 180,
  tree: 200,
  psLines: 60,
  psChars: 4000,
}

export function splitLines(content: string): string[] {
  const lines = content.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

export function usesCrlf(content: string): boolean {
  return content.includes('\r\n')
}

export function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n')
}

export function clipLine(line: string, max = AX_LIMITS.line): string {
  if (line.length <= max) return line
  return `${line.slice(0, max)}…`
}

/**
 * Fold CR and CRLF to LF, then trim the end. A log inside both caps is that
 * string, with no marker; a trailing newline is not an extra line.
 * Past either cap, keep a head and a tail. Each side gets half of `maxLines`
 * and half of `maxChars` (the tail takes the extra unit when a cap is odd) so
 * the tail can hold a trailing test or build summary. `# +N` is the JavaScript
 * `string.length` of the omitted middle. The marker line counts against
 * neither cap. An empty body has no marker.
 */
export function clipBlock(text: string, maxLines: number, maxChars: number): string {
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trimEnd()
  if (!normalized || maxLines <= 0 || maxChars <= 0) return ''
  if (normalized.split('\n').length <= maxLines && normalized.length <= maxChars) return normalized

  const tailLines = Math.ceil(maxLines / 2)
  const headLines = maxLines - tailLines
  const tailChars = Math.ceil(maxChars / 2)
  const headChars = maxChars - tailChars
  const head = prefixWithin(normalized, headLines, headChars)
  const tail = suffixWithin(normalized, tailLines, tailChars)
  if (!head && !tail) return ''
  if (head.length + tail.length >= normalized.length) return normalized
  const omitted = normalized.length - head.length - tail.length
  return [head, `# +${omitted}`, tail].filter((part) => part.length > 0).join('\n')
}

function prefixWithin(text: string, maxLines: number, maxChars: number): string {
  if (maxLines <= 0 || maxChars <= 0 || text.length === 0) return ''
  const slice = text.slice(0, Math.min(text.length, maxChars))
  const parts = slice.split('\n')
  if (parts.length <= maxLines) return slice
  return parts.slice(0, maxLines).join('\n')
}

function suffixWithin(text: string, maxLines: number, maxChars: number): string {
  if (maxLines <= 0 || maxChars <= 0 || text.length === 0) return ''
  const slice = text.slice(Math.max(0, text.length - maxChars))
  const parts = slice.split('\n')
  if (parts.length <= maxLines) return slice
  return parts.slice(parts.length - maxLines).join('\n')
}
