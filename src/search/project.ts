import type { BufferState } from '../model/types'
import type { Workspace } from '../workspace/types'
import type { SearchQuery } from './match'
import { emptyReport, SEARCH_LIMITS, type SearchReport } from './report'
import { mergeReports, scanFiles, type ScanLimits } from './scan'

export async function searchProject(
  workspace: Pick<Workspace, 'searchContent'>,
  buffers: Record<string, BufferState>,
  query: SearchQuery,
  signal: AbortSignal,
  limits?: Partial<ScanLimits>,
  onProgress?: (report: SearchReport) => void,
): Promise<SearchReport> {
  const cap = { ...SEARCH_LIMITS, ...limits }
  if (!query.text) return emptyReport(cap.maxFiles)
  const dirty: { path: string; text: string; keep: true }[] = []
  for (const [path, buffer] of Object.entries(buffers)) {
    if (buffer.content !== buffer.saved) dirty.push({ path, text: buffer.content, keep: true })
  }
  const memory = await scanFiles({
    files: dirty,
    query,
    signal,
    limits: cap,
  })
  if (memory.badRegex) return memory
  if (signal.aborted) return { ...memory, cancelled: true }
  if (memory.hits.length) onProgress?.(memory)
  let disk: SearchReport
  try {
    disk = await workspace.searchContent(
      {
        pattern: query.text,
        caseSensitive: query.caseSensitive,
        wholeWord: query.wholeWord,
        regex: query.regex,
        exclude: dirty.map((file) => file.path),
        maxMatches: cap.maxMatches,
        maxFiles: cap.maxFiles,
        maxFileBytes: cap.maxFileBytes,
        maxMillis: cap.maxMillis,
      },
      signal,
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : '搜索没有完成'
    return { ...memory, failed: message.slice(0, 180), cancelled: signal.aborted }
  }
  const merged = mergeReports(disk, memory, cap.maxMatches)
  if (signal.aborted) merged.cancelled = true
  return merged
}
