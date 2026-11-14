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
  write(path: string, content: string): Promise<void>
  remove(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  mkdir(path: string): Promise<void>
  exec(command: string, signal: AbortSignal): Promise<ExecResult>
}
