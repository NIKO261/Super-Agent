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
  const normalized = normalizeBlock(text)
  if (!normalized || maxLines <= 0 || maxChars <= 0) return ''
  if (fitsBlock(normalized, maxLines, maxChars)) return normalized

  const lines = splitBudget(maxLines)
  const chars = splitBudget(maxChars)
  const head = prefixWithin(normalized, lines.head, chars.head)
  const tail = suffixWithin(normalized, lines.tail, chars.tail)
  if (!head && !tail) return ''
  if (head.length + tail.length >= normalized.length) return normalized
  const omitted = normalized.length - head.length - tail.length
  return [head, `# +${omitted}`, tail].filter((part) => part.length > 0).join('\n')
}

const FAILURE_CONTEXT = 2

// Conservative, case-insensitive anchors on one already-normalized line.
// Word-style FAIL / FAILED / FAILURE / ERROR, plus the listed phrases and marks.
const FAILURE_LINE =
  /\b(?:fail(?:ed|ure)?|error)\b|\bassertionerror\b|exception\b|panic:|(?:^|\s)not ok\b|\berror\s+ts\d+|\b(?:expected|actual)\b|[✖×✗]/i

/**
 * Failed `ps` only. Exit 0 stays on `clipBlock`. Same caps and newline folding.
 * A log that fits, or an omitted middle with no failure line, matches `clipBlock`.
 * Otherwise keep failure lines from that middle (earliest first, plus up to two
 * lines above each) and spend the leftover budget on a head and a tail. Kept
 * body text stays within both caps. Each `# +N` is one omitted span's
 * `string.length` and does not count against either cap.
 */
export function clipFailedPs(text: string, maxLines: number, maxChars: number): string {
  const normalized = normalizeBlock(text)
  if (!normalized || maxLines <= 0 || maxChars <= 0) return ''
  if (fitsBlock(normalized, maxLines, maxChars)) return normalized

  const lines = splitBudget(maxLines)
  const chars = splitBudget(maxChars)
  const head = prefixWithin(normalized, lines.head, chars.head)
  const tail = suffixWithin(normalized, lines.tail, chars.tail)
  if (!head && !tail) return ''
  if (head.length + tail.length >= normalized.length) return normalized

  const middleStart = head.length
  const middleEnd = normalized.length - tail.length
  const spans = lineSpans(normalized)
  const regions = failureRegions(normalized, spans, middleStart, middleEnd, maxLines, maxChars)
  if (regions.length === 0) return clipBlock(text, maxLines, maxChars)

  const used = measureRegions(normalized, regions)
  const remainLines = splitBudget(Math.max(0, maxLines - used.lines))
  const remainChars = splitBudget(Math.max(0, maxChars - used.chars))
  let headText = prefixWithin(normalized, remainLines.head, remainChars.head)
  let tailText = suffixWithin(normalized, remainLines.tail, remainChars.tail)
  const first = Math.min(...regions.map((region) => region.start))
  const last = Math.max(...regions.map((region) => region.end))
  if (headText.length > first) {
    headText = normalized.slice(0, first)
    if (headText.endsWith('\n')) headText = headText.slice(0, -1)
  }
  if (tailText && normalized.length - tailText.length < last) {
    let rest = normalized.slice(last)
    if (rest.startsWith('\n')) rest = rest.slice(1)
    tailText = suffixWithin(rest, remainLines.tail, remainChars.tail)
  }

  const kept: Region[] = [...regions]
  if (headText) kept.push({ start: 0, end: headText.length })
  if (tailText) kept.push({ start: normalized.length - tailText.length, end: normalized.length })
  return renderKept(normalized, kept)
}

/**
 * `clipFailedPs` at a character budget. Null when the omitted middle has no
 * failure line, so the caller can keep its own tail. Body text stays within
 * `maxChars`. Each `# +N` is extra and is that span's `string.length`.
 * The line cap does not bind before the character cap.
 */
export function clipFailedWithin(text: string, maxChars: number): string | null {
  if (maxChars <= 0) return null
  const maxLines = maxChars + 1
  const failed = clipFailedPs(text, maxLines, maxChars)
  if (failed === clipBlock(text, maxLines, maxChars)) return null
  return failed
}

function normalizeBlock(text: string): string {
  return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trimEnd()
}

function fitsBlock(normalized: string, maxLines: number, maxChars: number): boolean {
  return normalized.split('\n').length <= maxLines && normalized.length <= maxChars
}

function splitBudget(max: number): { head: number; tail: number } {
  const tail = Math.ceil(max / 2)
  return { head: max - tail, tail }
}

type Region = { start: number; end: number }

type LineSpan = { text: string; start: number; end: number }

type FailureHit = {
  line: number
  keepStart: number
  keepEnd: number
  matchStart: number
  matchEnd: number
  full: boolean
}

function lineSpans(text: string): LineSpan[] {
  const spans: LineSpan[] = []
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== '\n') continue
    spans.push({ text: text.slice(start, index), start, end: index })
    start = index + 1
  }
  spans.push({ text: text.slice(start), start, end: text.length })
  return spans
}

function failureRegions(
  text: string,
  lines: LineSpan[],
  middleStart: number,
  middleEnd: number,
  maxLines: number,
  maxChars: number,
): Region[] {
  const hits = failureHits(text, lines, middleStart, middleEnd)
  if (hits.length === 0) return []

  const chosen: number[] = []
  const missed: FailureHit[] = []
  const tryLine = (index: number): boolean => {
    const line = lines[index]
    if (!line || line.start < middleStart || line.end > middleEnd) return false
    if (chosen.includes(index)) return true
    const regions = regionsFromLineIndexes(lines, [...chosen, index])
    const size = measureRegions(text, regions)
    if (size.lines > maxLines || size.chars > maxChars) return false
    chosen.push(index)
    return true
  }
  for (const hit of hits) {
    if (!hit.full || !tryLine(hit.line)) missed.push(hit)
  }

  let regions = regionsFromLineIndexes(lines, chosen)
  for (const hit of missed) regions = addFailureWindow(text, regions, hit, maxLines, maxChars)
  for (let distance = 1; distance <= FAILURE_CONTEXT; distance += 1) {
    for (const hit of hits) {
      if (!hit.full) continue
      const line = lines[hit.line - distance]
      if (!line || line.start < middleStart || line.end > middleEnd) continue
      const region = { start: line.start, end: line.end }
      if (region.end <= region.start || covers(regions, region.start, region.end)) continue
      if (!fitsRegions(text, regions, region, maxLines, maxChars)) continue
      regions = absorbRegions(text, [...regions, region])
    }
  }
  return regions
}

function failureHits(text: string, lines: LineSpan[], middleStart: number, middleEnd: number): FailureHit[] {
  const hits: FailureHit[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line) continue
    const keepStart = Math.max(line.start, middleStart)
    const keepEnd = Math.min(line.end, middleEnd)
    if (keepStart >= keepEnd) continue
    const match = new RegExp(FAILURE_LINE.source, 'i').exec(text.slice(keepStart, keepEnd))
    if (!match || match[0].length === 0) continue
    hits.push({
      line: index,
      keepStart,
      keepEnd,
      matchStart: keepStart + match.index,
      matchEnd: keepStart + match.index + match[0].length,
      full: line.start >= middleStart && line.end <= middleEnd,
    })
  }
  return hits
}

function addFailureWindow(text: string, regions: Region[], hit: FailureHit, maxLines: number, maxChars: number): Region[] {
  const whole = { start: hit.keepStart, end: hit.keepEnd }
  if (covers(regions, hit.matchStart, hit.matchEnd)) return regions
  if (fitsRegions(text, regions, whole, maxLines, maxChars)) return absorbRegions(text, [...regions, whole])
  const size = measureRegions(text, regions)
  let room = maxChars - size.chars
  for (let trim = 0; trim <= 2 && room - trim >= 1; trim += 1) {
    const window = windowAround(hit.keepStart, hit.keepEnd, hit.matchStart, hit.matchEnd, room - trim)
    if (!fitsRegions(text, regions, window, maxLines, maxChars)) continue
    return absorbRegions(text, [...regions, window])
  }
  return regions
}

function fitsRegions(text: string, regions: Region[], extra: Region, maxLines: number, maxChars: number): boolean {
  if (extra.end <= extra.start) return false
  const size = measureRegions(text, absorbRegions(text, [...regions, extra]))
  return size.lines <= maxLines && size.chars <= maxChars
}

function covers(regions: Region[], start: number, end: number): boolean {
  return regions.some((region) => region.start <= start && region.end >= end)
}

function windowAround(keepStart: number, keepEnd: number, matchStart: number, matchEnd: number, budget: number): Region {
  const width = Math.min(Math.max(0, budget), keepEnd - keepStart)
  if (width <= 0) return { start: keepStart, end: keepStart }
  const startAt = Math.max(keepStart, matchStart)
  const endAt = Math.min(keepEnd, matchEnd)
  if (endAt - startAt > width) return { start: startAt, end: startAt + width }
  const end = Math.min(keepEnd, startAt + width)
  const start = Math.max(keepStart, end - width)
  return { start, end }
}

function regionsFromLineIndexes(lines: LineSpan[], indexes: readonly number[]): Region[] {
  const sorted = [...new Set(indexes)].sort((left, right) => left - right)
  const regions: Region[] = []
  let previous: number | null = null
  for (const index of sorted) {
    const line = lines[index]
    if (!line) continue
    const last = regions[regions.length - 1]
    if (last && previous === index - 1) last.end = line.end
    else regions.push({ start: line.start, end: line.end })
    previous = index
  }
  return regions.filter((region) => region.end > region.start)
}

function absorbRegions(text: string, regions: Region[]): Region[] {
  const sorted = regions.filter((region) => region.end > region.start).sort((left, right) => left.start - right.start)
  const merged: Region[] = []
  for (const region of sorted) {
    const prev = merged[merged.length - 1]
    if (!prev) {
      merged.push({ ...region })
      continue
    }
    if (region.start <= prev.end) {
      prev.end = Math.max(prev.end, region.end)
      continue
    }
    if (region.start === prev.end + 1 && text[prev.end] === '\n') {
      prev.end = region.end
      continue
    }
    merged.push({ ...region })
  }
  return merged
}

function measureRegions(text: string, regions: Region[]): { lines: number; chars: number } {
  let lines = 0
  let chars = 0
  for (const region of regions) {
    const slice = text.slice(region.start, region.end)
    if (!slice) continue
    chars += slice.length
    lines += slice.split('\n').length
  }
  return { lines, chars }
}

function renderKept(text: string, regions: Region[]): string {
  const sorted = regions.filter((region) => region.end > region.start).sort((left, right) => left.start - right.start)
  const merged: Region[] = []
  for (const region of sorted) {
    const prev = merged[merged.length - 1]
    if (prev && region.start <= prev.end) prev.end = Math.max(prev.end, region.end)
    else merged.push({ ...region })
  }
  if (merged.length === 0) return ''
  const parts: string[] = []
  const first = merged[0]
  if (first && first.start > 0) parts.push(`# +${first.start}`)
  for (let index = 0; index < merged.length; index += 1) {
    const region = merged[index]
    if (!region) continue
    parts.push(text.slice(region.start, region.end))
    const next = merged[index + 1]
    if (next && next.start > region.end) parts.push(`# +${next.start - region.end}`)
  }
  const last = merged[merged.length - 1]
  if (last && last.end < text.length) parts.push(`# +${text.length - last.end}`)
  return parts.join('\n')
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
