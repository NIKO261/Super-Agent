export type MatchRange = { startLine: number; startColumn: number; endLine: number; endColumn: number }

/** Monaco columns are 1-based and the end column is exclusive. Clamp into the open buffer. */
export function selectionForMatch(
  target: { line: number; column: number; length: number },
  lineCount: number,
  maxColumn: (line: number) => number,
): MatchRange {
  const startLine = Math.min(Math.max(1, Math.floor(target.line) || 1), Math.max(1, lineCount))
  const max = Math.max(1, maxColumn(startLine))
  const startColumn = Math.min(Math.max(1, Math.floor(target.column) || 1), max)
  const endColumn = Math.min(Math.max(startColumn, startColumn + Math.max(0, target.length)), max)
  return { startLine, startColumn, endLine: startLine, endColumn }
}
