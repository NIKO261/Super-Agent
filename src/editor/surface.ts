export type EditorSurface = 'editor' | 'welcome' | 'diff'

/** Exactly one surface. The welcome screen must not paint over an open file. */
export function editorSurface(activePath: string | null, hasOverlay: boolean): EditorSurface {
  if (hasOverlay) return 'diff'
  if (activePath) return 'editor'
  return 'welcome'
}
