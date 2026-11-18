import type { EditRecord } from '../ax/run'
import type { BufferState, SelectionState, TreeComposer } from '../model/types'
import type { LeaveChoice } from '../window/close-guard'
import type { DirEntry } from './types'

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

/** Same rules as workspace_create_project in Rust. A bad name never reaches the disk. */
export function projectNameError(name: string): 'empty' | 'invalid' | null {
  const trimmed = name.trim()
  if (!trimmed) return 'empty'
  if (trimmed.length > 80 || trimmed === '.' || trimmed === '..') return 'invalid'
  if (trimmed.endsWith('.') || trimmed.endsWith(' ')) return 'invalid'
  if (/[<>:"/\\|?*]/.test(trimmed) || [...trimmed].some((char) => char.charCodeAt(0) < 32)) return 'invalid'
  if (RESERVED.test(trimmed)) return 'invalid'
  return null
}

export function projectNameMessage(reason: 'empty' | 'invalid' | 'exists' | 'permission' | 'parent'): string {
  if (reason === 'empty') return '先写一个项目名'
  if (reason === 'exists') return '这个名字的文件夹已经在了，没有覆盖'
  if (reason === 'permission') return '没有权限在这里创建文件夹'
  if (reason === 'parent') return '所选的父文件夹不存在'
  return '项目名不能包含 \\ / : * ? " < > |，也不能是 . 或 ..'
}

export type CreatePlan =
  | { ok: true; name: string; scaffold: false }
  | { ok: false; reason: 'empty' | 'invalid' | 'exists' }

/**
 * A new project is an empty directory. Never scaffold sample files into it, and never reuse
 * a folder that is already there.
 */
export function planCreate(name: string, destination: 'missing' | 'present'): CreatePlan {
  const reason = projectNameError(name)
  if (reason) return { ok: false, reason }
  if (destination === 'present') return { ok: false, reason: 'exists' }
  return { ok: true, name: name.trim(), scaffold: false }
}

export function dirtyPaths(buffers: Record<string, BufferState>): string[] {
  return Object.keys(buffers).filter((path) => buffers[path]!.content !== buffers[path]!.saved).sort()
}

/** Dirty buffers for this exact file, or for every open dirty buffer inside this folder. */
export function dirtyUnder(buffers: Record<string, BufferState>, target: string): string[] {
  const prefix = `${target}/`
  return dirtyPaths(buffers).filter((path) => path === target || path.startsWith(prefix))
}

export type SwitchGate = 'running' | 'ask' | 'cancel' | 'proceed'

/** Unsaved buffers and a running agent block a workspace change until the user decides. A failed save does not proceed. */
export function switchGate(input: { running: boolean; dirty: string[]; choice: LeaveChoice | null; saved?: boolean }): SwitchGate {
  if (input.running) return 'running'
  if (input.dirty.length === 0) return 'proceed'
  if (input.choice === 'discard') return 'proceed'
  if (input.choice === 'save') return input.saved ? 'proceed' : 'cancel'
  if (input.choice === 'cancel') return 'cancel'
  return 'ask'
}

export function freshEditorState(): {
  tabs: string[]
  buffers: Record<string, BufferState>
  activePath: null
  undo: EditRecord[][]
  selection: SelectionState | null
  diff: null
  composer: TreeComposer | null
  entries: Record<string, DirEntry[]>
  expanded: Record<string, boolean>
} {
  return {
    tabs: [],
    buffers: {},
    activePath: null,
    undo: [],
    selection: null,
    diff: null,
    composer: null,
    entries: {},
    expanded: { '': true },
  }
}

export function workspaceTitle(settings: { folder: string | null; label: string }): string {
  const named = settings.label.trim()
  if (named) return named
  if (settings.folder) {
    const parts = settings.folder.split(/[/\\]/).filter(Boolean)
    return parts.at(-1) || settings.folder
  }
  return 'lumen'
}

export function folderName(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean)
  return parts.at(-1) || path
}

/** A dismissed native folder dialog comes back as null or a blank string. That is a cancel. */
export function pickedFolder(value: string | string[] | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}
