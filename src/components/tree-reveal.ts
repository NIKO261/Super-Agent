export const treeScrollOptions = { block: 'nearest', inline: 'nearest' } as const

type TreeRow = {
  getAttribute(name: string): string | null
  scrollIntoView(options?: ScrollIntoViewOptions): void
}

/** Scroll the sidebar row for `path` into view. Matches `data-tree-path` text, so quotes in a path stay literal. */
export function revealTreeRow(root: { querySelectorAll(selector: string): Iterable<TreeRow> }, path: string): boolean {
  for (const row of root.querySelectorAll('[data-tree-path]')) {
    if (row.getAttribute('data-tree-path') !== path) continue
    row.scrollIntoView(treeScrollOptions)
    return true
  }
  return false
}
