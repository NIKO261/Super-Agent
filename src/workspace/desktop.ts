import { baseName } from '../lib/paths'
import { emptyReport, type SearchReport } from '../search/report'
import { pickedFolder } from './project'
import type { ContentQuery, DirEntry, ExecResult, ListedFiles, LocatedPath, Workspace } from './types'

export function isDesktop(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const mod = (await import('@tauri-apps/api/core')) as { invoke: Invoke }
  return mod.invoke<T>(command, args)
}

export class DesktopWorkspace implements Workspace {
  label: string
  root: string

  constructor(root: string, label?: string) {
    this.root = root
    this.label = label || baseName(root.replaceAll('\\', '/'))
  }

  list(dir: string): Promise<DirEntry[]> {
    return invoke('workspace_list', { root: this.root, dir })
  }

  listAll(): Promise<DirEntry[]> {
    return this.listFiles().then((listed) => listed.files)
  }

  listFiles(): Promise<ListedFiles> {
    return invoke('workspace_files', { root: this.root })
  }

  searchContent(query: ContentQuery, signal: AbortSignal): Promise<SearchReport> {
    return searchDesktop(this.root, query, signal)
  }

  read(path: string): Promise<string> {
    return invoke('workspace_read', { root: this.root, path })
  }

  exists(path: string): Promise<boolean> {
    return invoke('workspace_exists', { root: this.root, path })
  }

  createFile(path: string, content: string): Promise<void> {
    return invoke('workspace_create_file', { root: this.root, path, content })
  }

  write(path: string, content: string): Promise<void> {
    return invoke('workspace_write', { root: this.root, path, content })
  }

  remove(path: string): Promise<void> {
    return invoke('workspace_remove', { root: this.root, path })
  }

  rename(from: string, to: string): Promise<void> {
    return invoke('workspace_rename', { root: this.root, from, to })
  }

  mkdir(path: string): Promise<void> {
    return invoke('workspace_mkdir', { root: this.root, path })
  }

  locate(path: string): Promise<LocatedPath> {
    return invoke('workspace_locate', { root: this.root, path })
  }

  reveal(path: string): Promise<void> {
    return invoke('workspace_reveal', { root: this.root, path })
  }

  exec(command: string, signal: AbortSignal): Promise<ExecResult> {
    return cancellableExec(command, signal, {
      run: (id, cmd) => invoke('workspace_exec', { cwd: this.root, command: cmd, id }),
      cancel: (id) => invoke('workspace_exec_cancel', { id }),
    })
  }
}

async function searchDesktop(root: string, query: ContentQuery, signal: AbortSignal): Promise<SearchReport> {
  const token = await invoke<number>('workspace_search_begin')
  const cancel = () => invoke('workspace_search_cancel', { token }).then(() => undefined, () => undefined)
  if (signal.aborted) {
    await cancel()
    return { ...emptyReport(query.maxFiles), cancelled: true }
  }
  const onAbort = () => { void cancel() }
  signal.addEventListener('abort', onAbort)
  try {
    const result = await invoke<SearchReport>('workspace_search', {
      root,
      token,
      pattern: query.pattern,
      caseSensitive: query.caseSensitive,
      wholeWord: query.wholeWord,
      regex: query.regex,
      exclude: query.exclude,
      maxMatches: query.maxMatches,
      maxFiles: query.maxFiles,
      maxFileBytes: query.maxFileBytes,
      maxMillis: query.maxMillis,
    })
    if (signal.aborted) return { ...result, cancelled: true }
    return result
  } catch (error) {
    if (signal.aborted) return { ...emptyReport(query.maxFiles), cancelled: true }
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export type ExecTransport = {
  run: (id: string, command: string) => Promise<ExecResult>
  cancel: (id: string) => Promise<void>
}

/**
 * Tauri commands cannot see an AbortSignal. The id lets abort kill that one child
 * instead of waiting out the exec safety cap.
 */
export async function cancellableExec(command: string, signal: AbortSignal, transport: ExecTransport): Promise<ExecResult> {
  if (signal.aborted) return { code: 1, output: 'aborted' }
  const id = crypto.randomUUID()
  let cancelTask: Promise<void> | null = null
  const onAbort = () => {
    cancelTask ??= transport.cancel(id).then(
      () => undefined,
      () => undefined,
    )
  }
  signal.addEventListener('abort', onAbort)
  if (signal.aborted) onAbort()
  try {
    const result = await transport.run(id, command)
    if (signal.aborted) return { code: 1, output: 'aborted' }
    return result
  } catch (error) {
    if (signal.aborted || isAbortError(error)) return { code: 1, output: 'aborted' }
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
    if (cancelTask) await cancelTask
  }
}

function isAbortError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return message.toLowerCase().includes('aborted')
}

/** Stop the agent, kill in-flight exec, and tear down the PowerShell session. */
export async function releaseDesktopProcesses(actions: {
  stop: () => void
  cancelExec: () => Promise<void>
  killPty: () => Promise<void>
}): Promise<void> {
  try {
    actions.stop()
  } finally {
    await Promise.allSettled([actions.cancelExec(), actions.killPty()])
  }
}

export function cancelAllExec(): Promise<void> {
  return invoke('workspace_exec_cancel_all')
}

export async function pickDirectory(title: string): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog')
  const picked = await open({ directory: true, multiple: false, title })
  return pickedFolder(picked)
}

export async function createProjectFolder(parent: string, name: string): Promise<string> {
  return invoke('workspace_create_project', { parent, name })
}

export async function prepareSample(files: Record<string, string>, force = false): Promise<string> {
  return invoke('workspace_prepare_sample', { files, force })
}

export async function ptyStart(cwd: string, cols: number, rows: number): Promise<void> {
  await invoke('pty_start', { cwd, cols, rows })
}

export async function ptyWrite(data: string): Promise<void> {
  await invoke('pty_write', { data })
}

export async function ptyResize(cols: number, rows: number): Promise<void> {
  await invoke('pty_resize', { cols, rows })
}

export async function ptyKill(): Promise<void> {
  await invoke('pty_kill')
}

export async function listenPty(onData: (data: string) => void): Promise<() => void> {
  const { listen } = await import('@tauri-apps/api/event')
  const unlisten = await listen<string>('pty-output', (event) => onData(event.payload))
  return unlisten
}
