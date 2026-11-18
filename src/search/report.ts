import { FILE_INDEX_LIMIT, SKIP_NOTE } from './skip'

export type SearchHit = {
  path: string
  line: number
  column: number
  length: number
  lineText: string
  textOffset: number
  clippedAfter: boolean
}

export type SearchReport = {
  hits: SearchHit[]
  scanned: number
  truncatedMatches: boolean
  truncatedFiles: boolean
  fileLimit: number
  timedOut: boolean
  cancelled: boolean
  skippedLarge: number
  skippedBinary: number
  skippedUnreadable: number
  badRegex: boolean
  failed: string | null
}

export const SEARCH_LIMITS = {
  maxMatches: 400,
  maxFiles: FILE_INDEX_LIMIT,
  maxFileBytes: 1_000_000,
  maxMillis: 8_000,
  yieldEvery: 40,
}

export function emptyReport(fileLimit = SEARCH_LIMITS.maxFiles): SearchReport {
  return {
    hits: [],
    scanned: 0,
    truncatedMatches: false,
    truncatedFiles: false,
    fileLimit,
    timedOut: false,
    cancelled: false,
    skippedLarge: 0,
    skippedBinary: 0,
    skippedUnreadable: 0,
    badRegex: false,
    failed: null,
  }
}

export function searchStatus(report: SearchReport | null, phase: 'idle' | 'running' | 'done'): string {
  if (phase === 'idle') return '输入要查找的文字。可区分大小写、全字匹配，或使用正则。'
  if (!report || (phase === 'running' && report.hits.length === 0 && !report.badRegex && !report.failed)) return '正在搜索…'
  if (report.badRegex) return '正则表达式无效'
  if (report.failed) return `搜索失败：${report.failed}`
  const bits: string[] = []
  if (phase === 'running') bits.push('正在搜索')
  bits.push(`${report.hits.length} 个结果`)
  if (report.truncatedMatches) bits.push('结果已截断，只显示前面的匹配')
  if (report.truncatedFiles) bits.push(`文件超过 ${report.fileLimit} 个，后面的没有搜`)
  if (report.timedOut) bits.push('搜索超时，结果不完整')
  if (report.skippedLarge > 0) bits.push(`跳过 ${report.skippedLarge} 个过大的文件`)
  if (report.skippedBinary > 0) bits.push(`跳过 ${report.skippedBinary} 个二进制文件`)
  if (report.skippedUnreadable > 0) bits.push(`${report.skippedUnreadable} 个文件没能读取`)
  if (report.cancelled) bits.push('搜索已取消')
  bits.push(SKIP_NOTE)
  return bits.join(' · ')
}

export type FileListPhase = 'loading' | 'ready' | 'error'

/** What Ctrl+P should say when the file index is incomplete. Null when the list is whole. */
export function fileListNote(input: {
  phase: FileListPhase
  truncated: boolean
  limit: number
  unreadable: number
  matchCount: number
  query: string
}): string | null {
  if (input.phase === 'loading') return '正在读取文件列表…'
  if (input.phase === 'error') return '文件列表没有读完'
  const parts: string[] = []
  if (input.truncated) {
    const tail = `文件超过 ${input.limit} 个，只索引了其中 ${input.limit} 个，其余名字不会出现`
    parts.push(input.matchCount === 0 && input.query.trim() ? `没有匹配。${tail}` : tail)
  }
  if (input.unreadable > 0) parts.push(`${input.unreadable} 个目录没能读取`)
  return parts.length ? parts.join(' · ') : null
}

export function previewParts(hit: Pick<SearchHit, 'lineText' | 'textOffset' | 'column' | 'length' | 'clippedAfter'>): { before: string; mark: string; after: string } {
  const start = Math.max(0, hit.column - 1 - hit.textOffset)
  const end = Math.max(start, start + hit.length)
  const safeStart = Math.min(start, hit.lineText.length)
  const safeEnd = Math.min(end, hit.lineText.length)
  return {
    before: `${hit.textOffset > 0 ? '…' : ''}${hit.lineText.slice(0, safeStart)}`,
    mark: hit.lineText.slice(safeStart, safeEnd),
    after: `${hit.lineText.slice(safeEnd)}${hit.clippedAfter ? '…' : ''}`,
  }
}

const LINE_WINDOW = 240

/** Keep the match, drop the rest of a minified line. Columns stay on the original line. */
export function clipLine(line: string, column: number, length: number): { lineText: string; textOffset: number; clippedAfter: boolean } {
  if (line.length <= LINE_WINDOW) return { lineText: line, textOffset: 0, clippedAfter: false }
  const start = Math.max(0, column - 1)
  const from = Math.max(0, start - 80)
  const to = Math.min(line.length, start + length + 120)
  return { lineText: line.slice(from, to), textOffset: from, clippedAfter: to < line.length }
}
