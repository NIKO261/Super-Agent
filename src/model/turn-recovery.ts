import type { OaiMessage } from '../agent/openai'
import { emptyUsage, type SessionUsage } from '../agent/usage'
import { parseAx } from '../ax/parse'
import type { EditRecord } from '../ax/run'
import type { BufferState, UiMessage } from './types'

/**
 * One finished user turn can be put back.
 * The conversation returns to the moment before that send, and files the agent
 * wrote go back when they still hold the agent's bytes.
 * Open editor text that is not the agent's result is left as the user has it.
 * Shell commands are not reversed. The session meter returns to the snapshot
 * taken before that turn's tokens were merged.
 * Checkpoints are saved with the workspace. After a restart, file restore follows
 * a stable workspace key; a matching key is the same project even when the
 * process epoch has moved. Image bytes are not put back into the compose box.
 */

/** Browser preview, and any workspace that is not a desktop folder. */
export const MEMORY_WORKSPACE_KEY = 'memory'

export type TurnCheckpoint = {
  sessionId: string
  /** Workspace generation when the turn started. File restore is refused after a switch. */
  workspaceEpoch: number
  /**
   * Stable project id captured at send. When set, file restore follows this
   * instead of a process epoch that a restart will not repeat.
   */
  workspaceKey?: string
  messages: UiMessage[]
  transcript: OaiMessage[]
  /** User text for this turn. Offered back into the compose box, never sent on its own. */
  prompt: string
  /** Pictures rode along. Their bytes are not kept, so they cannot be offered back. */
  hadImages: boolean
  /** A ps command ran. Those effects are outside the edit list. */
  shell: boolean
  edits: EditRecord[]
  /** Session meter before this turn's tokens were merged. */
  usage: SessionUsage
}

/**
 * Same folder after a restart, including Windows paths that flip between
 * backslashes and slashes. An empty folder is the in-memory workspace.
 */
export function workspaceStorageKey(folder: string | null | undefined): string {
  const trimmed = folder?.trim() ?? ''
  if (!trimmed) return MEMORY_WORKSPACE_KEY
  let path = trimmed.replaceAll('\\', '/')
  if (path.length > 1) path = path.replace(/\/+$/, '')
  return `folder:${path.toLowerCase()}`
}

/** A copy of the meter. Missing or invalid numbers become zero. The input is not mutated. */
export function snapshotUsage(usage: Partial<SessionUsage> | null | undefined): SessionUsage {
  return {
    promptTokens: finiteUsage(usage?.promptTokens),
    completionTokens: finiteUsage(usage?.completionTokens),
    cachedTokens: finiteUsage(usage?.cachedTokens),
    cachePromptTokens: finiteUsage(usage?.cachePromptTokens),
    tokensPerSecond: finiteUsage(usage?.tokensPerSecond),
    lastPromptTokens: finiteUsage(usage?.lastPromptTokens),
  }
}

/** Meter to write back. No snapshot means the session had nothing counted yet. */
export function restoredSessionUsage(usage: Partial<SessionUsage> | null | undefined): SessionUsage {
  if (!usage) return snapshotUsage(emptyUsage)
  return snapshotUsage(usage)
}

/** True when putting the snapshot back takes tokens off the meter. */
export function meterDropped(current: Partial<SessionUsage> | null | undefined, restored: SessionUsage): boolean {
  const before = finiteUsage(current?.promptTokens) + finiteUsage(current?.completionTokens)
  const after = restored.promptTokens + restored.completionTokens
  return after < before
}

export type OpenWorkspace = { epoch: number; key: string }

/**
 * File restore is allowed for the same project.
 * A stored workspace key wins over the epoch, so a restart can remap the epoch
 * and still restore. Checkpoints saved before keys existed still use the epoch.
 */
export function fileRestoreAllowed(
  checkpoint: Pick<TurnCheckpoint, 'workspaceEpoch' | 'workspaceKey'>,
  open: OpenWorkspace,
): boolean {
  if (checkpoint.workspaceKey) return checkpoint.workspaceKey === open.key
  return checkpoint.workspaceEpoch === open.epoch
}

/** Later turns in another project must not block paths, and later turns in this one must. */
export function sameCheckpointProject(
  left: Pick<TurnCheckpoint, 'workspaceEpoch' | 'workspaceKey'>,
  right: Pick<TurnCheckpoint, 'workspaceEpoch' | 'workspaceKey'>,
): boolean {
  if (left.workspaceKey && right.workspaceKey) return left.workspaceKey === right.workspaceKey
  return left.workspaceEpoch === right.workspaceEpoch
}

/**
 * When the saved project is the one just opened, stamp the new epoch so later
 * turns still line up. A different folder keeps its old epoch and will not restore files.
 */
export function alignRestoredCheckpoints(
  stack: readonly TurnCheckpoint[],
  savedKey: string | undefined,
  openKey: string,
  openEpoch: number,
): TurnCheckpoint[] {
  return stack.map((item) => {
    const key = item.workspaceKey || savedKey
    if (!key || key !== openKey) return item
    if (item.workspaceEpoch === openEpoch && item.workspaceKey === openKey) return item
    return { ...item, workspaceEpoch: openEpoch, workspaceKey: openKey }
  })
}

function finiteUsage(value: unknown): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : 0
  return number > 0 ? number : 0
}

export type DiskText = string | 'missing' | 'unreadable'

export type RecoveryAction =
  | { type: 'write'; path: string; content: string; editor: 'replace' | 'keep' | 'absent'; expectContent: string | null; expectDisk: DiskText }
  | { type: 'remove'; path: string; editor: 'drop' | 'keep' | 'absent'; expectContent: string | null; expectDisk: DiskText }
  | { type: 'rename'; from: string; to: string }
  | { type: 'leave'; path: string; reason: 'diverged' | 'unsaved' | 'unreadable' }

export type RecoveryPlan = {
  actions: RecoveryAction[]
  kept: string[]
}

/** True only when the script actually contains a ps statement. File text that says "ps" does not count. */
export function scriptUsesShell(script: string): boolean {
  try {
    return parseAx(script).some((statement) => statement.op === 'ps')
  } catch {
    return false
  }
}

export function turnUsedShell(tools: readonly { script: string }[]): boolean {
  return tools.some((tool) => scriptUsesShell(tool.script))
}

export function latestForSession(stack: readonly TurnCheckpoint[], sessionId: string): { checkpoint: TurnCheckpoint; index: number } | null {
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const checkpoint = stack[index]
    if (checkpoint?.sessionId === sessionId) return { checkpoint, index }
  }
  return null
}

/** Paths a later turn already changed. Restoring an older turn must not undo those. */
export function pathsBlockedByLaterTurns(later: readonly TurnCheckpoint[]): Set<string> {
  const blocked = new Set<string>()
  for (const turn of later) {
    for (const edit of turn.edits) {
      blocked.add(edit.path)
      if (edit.movedFrom) blocked.add(edit.movedFrom)
    }
  }
  return blocked
}

export function editsNotBlocked(edits: readonly EditRecord[], blocked: ReadonlySet<string>): { keep: EditRecord[]; left: string[] } {
  const keep: EditRecord[] = []
  const left: string[] = []
  for (const edit of edits) {
    if (blocked.has(edit.path) || (edit.movedFrom != null && blocked.has(edit.movedFrom))) left.push(edit.path)
    else keep.push(edit)
  }
  return { keep, left }
}

export function editPaths(edits: readonly EditRecord[]): string[] {
  const paths = new Set<string>()
  for (const edit of edits) {
    paths.add(edit.path)
    if (edit.movedFrom) paths.add(edit.movedFrom)
  }
  return [...paths]
}

/**
 * Decide how to put one turn's edits back, newest first.
 * `disk` is the bytes on disk now. A missing key is treated as missing.
 * The inputs are not mutated.
 */
export function planFileRecovery(
  edits: readonly EditRecord[],
  buffers: Readonly<Record<string, BufferState>>,
  disk: Readonly<Record<string, DiskText>>,
): RecoveryPlan {
  const files: Record<string, DiskText> = { ...disk }
  const open: Record<string, BufferState> = {}
  for (const [path, buffer] of Object.entries(buffers)) open[path] = { ...buffer }
  const actions: RecoveryAction[] = []
  const kept = new Set<string>()
  for (const edit of [...edits].reverse()) {
    if (edit.movedFrom) planRename(edit, files, open, actions, kept)
    else if (edit.created) planRemoveCreated(edit, files, open, actions, kept)
    else planRestoreBytes(edit, files, open, actions, kept)
  }
  return { actions, kept: [...kept] }
}

function planRestoreBytes(
  edit: EditRecord,
  files: Record<string, DiskText>,
  open: Record<string, BufferState>,
  actions: RecoveryAction[],
  kept: Set<string>,
) {
  const path = edit.path
  const current = files[path] ?? 'missing'
  const buffer = open[path]
  if (current === 'unreadable') {
    actions.push({ type: 'leave', path, reason: 'unreadable' })
    return
  }
  const diskMatchesAgent = edit.deleted ? current === 'missing' : current === edit.after
  const editorDiffers = Boolean(buffer && buffer.content !== edit.after)
  if (!diskMatchesAgent) {
    if (!edit.deleted && current === edit.before) {
      if (buffer && buffer.content === edit.after) {
        actions.push({ type: 'write', path, content: edit.before, editor: 'replace', expectContent: buffer.content, expectDisk: current })
        open[path] = { content: edit.before, saved: edit.before }
        return
      }
      if (editorDiffers && buffer && buffer.content !== edit.before) {
        actions.push({ type: 'leave', path, reason: 'unsaved' })
        kept.add(path)
      }
      return
    }
    actions.push({ type: 'leave', path, reason: editorDiffers ? 'unsaved' : 'diverged' })
    if (editorDiffers) kept.add(path)
    return
  }
  if (editorDiffers && buffer && buffer.content !== edit.before) {
    actions.push({
      type: 'write',
      path,
      content: edit.before,
      editor: 'keep',
      expectContent: buffer.content,
      expectDisk: edit.deleted ? 'missing' : current,
    })
    open[path] = { content: buffer.content, saved: edit.before }
    files[path] = edit.before
    kept.add(path)
    return
  }
  actions.push({
    type: 'write',
    path,
    content: edit.before,
    editor: buffer ? 'replace' : 'absent',
    expectContent: buffer?.content ?? null,
    expectDisk: edit.deleted ? 'missing' : current,
  })
  files[path] = edit.before
  if (buffer) open[path] = { content: edit.before, saved: edit.before }
}

function planRemoveCreated(
  edit: EditRecord,
  files: Record<string, DiskText>,
  open: Record<string, BufferState>,
  actions: RecoveryAction[],
  kept: Set<string>,
) {
  const path = edit.path
  const current = files[path] ?? 'missing'
  const buffer = open[path]
  if (current === 'unreadable') {
    actions.push({ type: 'leave', path, reason: 'unreadable' })
    return
  }
  const editorDiffers = Boolean(buffer && buffer.content !== edit.after)
  if (current === edit.after) {
    if (editorDiffers && buffer && buffer.content !== buffer.saved) {
      actions.push({ type: 'remove', path, editor: 'keep', expectContent: buffer.content, expectDisk: current })
      files[path] = 'missing'
      kept.add(path)
      return
    }
    if (editorDiffers && buffer) {
      actions.push({ type: 'leave', path, reason: 'unsaved' })
      kept.add(path)
      return
    }
    actions.push({ type: 'remove', path, editor: buffer ? 'drop' : 'absent', expectContent: buffer?.content ?? null, expectDisk: current })
    files[path] = 'missing'
    if (buffer) delete open[path]
    return
  }
  if (current === 'missing') {
    if (editorDiffers && buffer) {
      actions.push({ type: 'leave', path, reason: 'unsaved' })
      kept.add(path)
      return
    }
    if (buffer && buffer.content === edit.after) {
      actions.push({ type: 'remove', path, editor: 'drop', expectContent: buffer.content, expectDisk: 'missing' })
      delete open[path]
    }
    return
  }
  actions.push({ type: 'leave', path, reason: editorDiffers ? 'unsaved' : 'diverged' })
  if (editorDiffers) kept.add(path)
}

function planRename(
  edit: EditRecord,
  files: Record<string, DiskText>,
  open: Record<string, BufferState>,
  actions: RecoveryAction[],
  kept: Set<string>,
) {
  const from = edit.path
  const to = edit.movedFrom
  if (!to) return
  const source = files[from] ?? 'missing'
  const dest = files[to] ?? 'missing'
  if (source === 'unreadable' || dest === 'unreadable') {
    actions.push({ type: 'leave', path: from, reason: 'unreadable' })
    return
  }
  if (source === 'missing') {
    actions.push({ type: 'leave', path: from, reason: 'diverged' })
    return
  }
  const destBuffer = open[to]
  if (destBuffer && to !== from) {
    if (destBuffer.content !== destBuffer.saved) {
      actions.push({ type: 'leave', path: to, reason: 'unsaved' })
      kept.add(to)
      const sourceBuffer = open[from]
      if (sourceBuffer && sourceBuffer.content !== sourceBuffer.saved) kept.add(from)
      return
    }
    actions.push({ type: 'leave', path: to, reason: 'diverged' })
    return
  }
  if (dest !== 'missing' && from.toLowerCase() !== to.toLowerCase()) {
    actions.push({ type: 'leave', path: to, reason: 'diverged' })
    return
  }
  actions.push({ type: 'rename', from, to })
  files[to] = source
  files[from] = 'missing'
  const moving = open[from]
  if (moving) {
    open[to] = moving
    delete open[from]
  }
}

export type RecoveryReport = {
  restoredFiles: boolean
  kept: string[]
  left: string[]
  unread: string[]
  failed: string[]
  shell: boolean
  projectChanged: boolean
  hadImages: boolean
  /** The undone turn's estimated tokens were taken off the session meter. */
  usageRewound: boolean
}

export function describeRecovery(report: RecoveryReport): string {
  let body: string
  if (report.projectChanged) body = '对话已经拿掉。项目已经换过，文件没有动'
  else if (report.failed.length) body = `对话已经拿掉，但 ${report.failed.join('、')} 没能恢复`
  else if (report.left.length || report.unread.length) {
    const bits = ['对话已经拿掉']
    if (report.left.length) bits.push(`${report.left.join('、')} 后来改过，没有覆盖`)
    if (report.unread.length) bits.push(`${report.unread.join('、')} 没能读到，没有覆盖`)
    body = bits.join('。')
  } else if (report.restoredFiles && report.kept.length) body = '磁盘上的修改恢复了'
  else if (report.restoredFiles) body = '对话和这一轮改过的文件都恢复了'
  else body = '这一轮的对话已经拿掉'
  const extra: string[] = []
  if (report.kept.length) extra.push(`${report.kept.join('、')} 里没保存的内容还在`)
  if (report.shell) extra.push('终端命令改过的地方没有撤回')
  if (report.hadImages) extra.push('附图没有放回')
  if (report.usageRewound) extra.push('这一轮的估计 token 已从用量里拿掉')
  return [`已回到发送前。${body}`, ...extra].join('。') + '。'
}
