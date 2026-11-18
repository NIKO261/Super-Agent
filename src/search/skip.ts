/** Heavy directories left out of file-name search and Find in Files. Keep in sync with `SKIP` in `src-tauri/src/workspace.rs`. */
export const SKIP_DIRS = ['node_modules', '.git', 'dist', 'build', 'target', '.next', 'coverage', 'out'] as const

const SKIP = new Set<string>(SKIP_DIRS)

/** True when a parent directory is ignored. The file's own name is not a directory. */
export function isSkippedPath(path: string): boolean {
  const parts = path.replaceAll('\\', '/').split('/')
  parts.pop()
  return parts.some((part) => SKIP.has(part))
}

export const FILE_INDEX_LIMIT = 20_000

export const SKIP_NOTE = '已跳过 node_modules、.git、dist、build 等目录'
