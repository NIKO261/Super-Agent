import type { SearchReport } from '../search/report'

export type DirEntry = {
  name: string
  path: string
  kind: 'file' | 'dir'
  bytes: number
}

/** A file or folder that exists inside the workspace. `root` is the canonical workspace root. */
export type LocatedPath = {
  absolute: string
  relative: string
  kind: 'file' | 'dir'
  root: string
}

export type ListedFiles = {
  files: DirEntry[]
  truncated: boolean
  limit: number
  unreadable: number
}

export type ContentQuery = {
  pattern: string
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
  exclude: string[]
  maxMatches: number
  maxFiles: number
  maxFileBytes: number
  maxMillis: number
}

export type ExecResult = {
  code: number
  output: string
}

export interface Workspace {
  label: string
  root: string
  list(dir: string): Promise<DirEntry[]>
  listAll(): Promise<DirEntry[]>
  /** File index for Ctrl+P. `truncated` is set when the tree was cut off instead of failing quietly. */
  listFiles(): Promise<ListedFiles>
  /** Disk search. Callers overlay unsaved buffers themselves and pass those paths in `exclude`. */
  searchContent(query: ContentQuery, signal: AbortSignal): Promise<SearchReport>
  read(path: string): Promise<string>
  /** True when `path` is already a file or a directory. Does not create anything. */
  exists(path: string): Promise<boolean>
  /** Create `path` only when nothing is there. Fails with `exists` instead of replacing it. */
  createFile(path: string, content: string): Promise<void>
  write(path: string, content: string): Promise<void>
  remove(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  mkdir(path: string): Promise<void>
  /** Resolve `path` inside this workspace. Fails when it escapes or is not there. Does not write. */
  locate(path: string): Promise<LocatedPath>
  /** Show `path` in the system file manager. Fails when it escapes, is missing, or this is not the desktop app. */
  reveal(path: string): Promise<void>
  exec(command: string, signal: AbortSignal): Promise<ExecResult>
}
