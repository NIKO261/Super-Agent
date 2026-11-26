/**
 * How many dirty paths the request notice lists in full.
 * A longer list keeps a short head, `# +N`, and a short tail, same split as a
 * long `rp` line list: the tail takes the extra slot when the cap is odd.
 */
export const UNSAVED_PATH_LIMIT = 12

/** Stable prefix for the request-only unsaved-buffer notice. It is not stored on the transcript. */
export const UNSAVED_NOTICE_PREFIX = 'Unsaved editor buffers'

/**
 * English system notice for files whose editor text is not the saved copy.
 * Null when nothing is dirty. Paths are workspace-relative and sorted the same
 * way as `dirtyPaths`. The notice lists paths only. It is rebuilt for one
 * request and is not written into the session transcript.
 */
export function unsavedNotice(paths: readonly string[] | null | undefined): string | null {
  const listed = sortedPaths(paths)
  if (listed.length === 0) return null
  const shown = formatPathList(listed)
  const omitted = listed.length > UNSAVED_PATH_LIMIT
    ? ' The # +N line counts unsaved paths left out of this list.'
    : ''
  return [
    `${UNSAVED_NOTICE_PREFIX}:`,
    shown,
    `Do not assume these files match disk. A write, replace, copy-overwrite, or delete that would replace that unsaved text will ask the user first. A rejection leaves the disk and the unsaved buffer unchanged.${omitted}`,
  ].join('\n')
}

function sortedPaths(paths: readonly string[] | null | undefined): string[] {
  if (!paths || paths.length === 0) return []
  return paths.filter((path): path is string => typeof path === 'string').sort()
}

/**
 * Head, `# +N`, and a short tail. The tail takes the extra slot when the cap is odd.
 * The stale-test notice and the stale-command notice use the same split. Empty input is an empty string.
 */
export function formatPathList(paths: readonly string[], limit = UNSAVED_PATH_LIMIT): string {
  if (paths.length === 0) return ''
  if (paths.length <= limit) return paths.join('\n')
  const tail = Math.ceil(limit / 2)
  const head = limit - tail
  const hidden = paths.length - limit
  return [...paths.slice(0, head), `# +${hidden}`, ...paths.slice(paths.length - tail)].join('\n')
}
