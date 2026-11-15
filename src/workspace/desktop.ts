import { baseName } from '../lib/paths'
import { pickedFolder } from './project'
import type { DirEntry, ExecResult, Workspace } from './types'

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
    return invoke('workspace_files', { root: this.root })
  }

  read(path: string): Promise<string> {
    return invoke('workspace_read', { root: this.root, path })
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

  exec(command: string, _signal: AbortSignal): Promise<ExecResult> {
    return invoke('workspace_exec', { cwd: this.root, command })
  }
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
