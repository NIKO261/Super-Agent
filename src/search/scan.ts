import { splitLines } from '../ax/text'
import { compileQuery, type SearchQuery } from './match'
import { clipLine, emptyReport, SEARCH_LIMITS, type SearchHit, type SearchReport } from './report'
import { isSkippedPath } from './skip'

export type ScanFile = { path: string; text?: string; bytes?: number; keep?: boolean }

export type ScanLimits = {
  maxMatches: number
  maxFiles: number
  maxFileBytes: number
  maxMillis: number
  yieldEvery: number
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

export async function scanFiles(input: {
  files: readonly ScanFile[]
  read?: (path: string) => Promise<string>
  query: SearchQuery
  signal: AbortSignal
  limits?: Partial<ScanLimits>
  listTruncated?: boolean
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  onProgress?: (report: SearchReport) => void
}): Promise<SearchReport> {
  const limits: ScanLimits = { ...SEARCH_LIMITS, ...input.limits }
  const report = emptyReport(limits.maxFiles)
  if (input.listTruncated) report.truncatedFiles = true
  const compiled = compileQuery(input.query)
  if ('error' in compiled) {
    report.badRegex = compiled.error !== 'empty'
    return report
  }
  const now = input.now ?? (() => Date.now())
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const started = now()
  let sinceYield = 0

  for (const file of input.files) {
    if (input.signal.aborted) {
      report.cancelled = true
      break
    }
    if (now() - started >= limits.maxMillis) {
      report.timedOut = true
      break
    }
    if (!file.keep && isSkippedPath(file.path)) continue
    if (report.scanned >= limits.maxFiles) {
      report.truncatedFiles = true
      break
    }
    if ((file.bytes ?? 0) > limits.maxFileBytes) {
      report.skippedLarge += 1
      report.scanned += 1
      continue
    }
    let text = file.text
    if (text === undefined) {
      try {
        text = await input.read?.(file.path)
      } catch {
        text = undefined
      }
      if (text === undefined) {
        report.skippedUnreadable += 1
        report.scanned += 1
        continue
      }
    }
    if (text.includes('\0') || byteLength(text) > limits.maxFileBytes) {
      if (text.includes('\0')) report.skippedBinary += 1
      else report.skippedLarge += 1
      report.scanned += 1
      continue
    }
    const lines = splitLines(text)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      for (const hit of compiled.find(line)) {
        if (report.hits.length >= limits.maxMatches) {
          report.truncatedMatches = true
          break
        }
        const clipped = clipLine(line, hit.column, hit.length)
        report.hits.push({
          path: file.path,
          line: index + 1,
          column: hit.column,
          length: hit.length,
          ...clipped,
        })
      }
      if (report.truncatedMatches) break
    }
    report.scanned += 1
    if (report.truncatedMatches) break
    sinceYield += 1
    if (sinceYield >= limits.yieldEvery) {
      sinceYield = 0
      input.onProgress?.(snapshot(report))
      await sleep(0)
    }
  }
  return report
}

export function mergeReports(disk: SearchReport, memory: SearchReport, maxMatches: number): SearchReport {
  if (disk.badRegex || memory.badRegex) {
    return { ...emptyReport(disk.fileLimit), badRegex: true }
  }
  const hits = [...memory.hits, ...disk.hits].sort(compareHits)
  const truncatedMatches = disk.truncatedMatches || memory.truncatedMatches || hits.length > maxMatches
  return {
    hits: hits.slice(0, maxMatches),
    scanned: disk.scanned + memory.scanned,
    truncatedMatches,
    truncatedFiles: disk.truncatedFiles || memory.truncatedFiles,
    fileLimit: disk.fileLimit || memory.fileLimit,
    timedOut: disk.timedOut || memory.timedOut,
    cancelled: disk.cancelled || memory.cancelled,
    skippedLarge: disk.skippedLarge + memory.skippedLarge,
    skippedBinary: disk.skippedBinary + memory.skippedBinary,
    skippedUnreadable: disk.skippedUnreadable + memory.skippedUnreadable,
    badRegex: false,
    failed: disk.failed ?? memory.failed,
  }
}

function compareHits(a: SearchHit, b: SearchHit): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1
  if (a.line !== b.line) return a.line - b.line
  return a.column - b.column
}

function snapshot(report: SearchReport): SearchReport {
  return { ...report, hits: report.hits.slice() }
}
