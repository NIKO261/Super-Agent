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

export function clipBlock(text: string, maxLines: number, maxChars: number): string {
  let lines = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n')
  let clipped = false
  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines)
    clipped = true
  }
  let body = lines.join('\n')
  if (body.length > maxChars) {
    body = body.slice(0, maxChars)
    clipped = true
  }
  body = body.trimEnd()
  return clipped && body ? `${body}\n# +truncated` : body
}
