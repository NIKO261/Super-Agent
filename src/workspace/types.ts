export type DirEntry = {
  name: string
  path: string
  kind: 'file' | 'dir'
  bytes: number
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
  read(path: string): Promise<string>
  /** True when `path` is already a file or a directory. Does not create anything. */
  exists(path: string): Promise<boolean>
  /** Create `path` only when nothing is there. Fails with `exists` instead of replacing it. */
  createFile(path: string, content: string): Promise<void>
  write(path: string, content: string): Promise<void>
  remove(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  mkdir(path: string): Promise<void>
  exec(command: string, signal: AbortSignal): Promise<ExecResult>
}
