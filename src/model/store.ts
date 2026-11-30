import { create } from 'zustand'
import { budgetStartMessage, budgetStopMessage, checkBudget } from '../agent/budget'
import { supportsVision } from '../agent/catalog'
import { diskTranscript, isImageDataUrl } from '../agent/images'
import { resumeTurn, runTurn, stripPauseNote, transcriptBeforePause, type ToolView, type TurnResult, type TurnUpdate } from '../agent/loop'
import { describeFailure } from '../agent/errors'
import type { OaiMessage } from '../agent/openai'
import { buildRequestPreview, contextNotes, fittedPayload, type MentionFile } from '../agent/preview'
import { userContent, wantsFrontend, type PromptMode } from '../agent/prompt'
import type { AxIo, EditRecord } from '../ax/run'
import { normalizePath, parentPath } from '../lib/paths'
import { pushTerminal } from '../terminal/bus'
import { colorize, toTerm } from '../terminal/color'
import { currentWorkspace, replaceWithSample, setWorkspace } from '../workspace/active'
import { createProjectFolder, DesktopWorkspace, isDesktop, pickDirectory, prepareSample } from '../workspace/desktop'
import { childNames, entryName, NAME_TAKEN } from '../workspace/entry'
import { MemoryWorkspace } from '../workspace/memory'
import { locateMessage, NO_ACTIVE_FILE } from '../workspace/locate'
import { dirtyPaths, dirtyUnder, folderName, freshEditorState, projectNameError, projectNameMessage, switchGate } from '../workspace/project'
import { closeGuardDecision, deleteGuardDecision, type LeaveChoice, type LeaveReason } from '../window/close-guard'
import { sampleFiles } from '../workspace/sample'
import type { DirEntry, Workspace } from '../workspace/types'
import { dirsToRefresh, reconcileBuffer, type DiskChoice } from './disk-sync'
import { loadPersisted, prepareUndoForDisk, readPersistedUndo, savePersisted } from './persist'
import { emptyUsage, estimateMessages, mergeUsage, type TokenUsage } from '../agent/usage'
import type { BufferState, IdeSettings, PendingCommand, Persisted, ReviewState, SelectionState, Session, TreeComposer, UiMessage } from './types'
import {
  alignRestoredCheckpoints,
  describeRecovery,
  editPaths,
  editsNotBlocked,
  fileRestoreAllowed,
  latestForSession,
  MEMORY_WORKSPACE_KEY,
  meterDropped,
  pathsBlockedByLaterTurns,
  sameCheckpointProject,
  planFileRecovery,
  restoredSessionUsage,
  snapshotUsage,
  turnUsedShell,
  workspaceStorageKey,
  type DiskText,
  type RecoveryAction,
  type TurnCheckpoint,
} from './turn-recovery'
import { defaultSettings } from './types'
import { loadPytestLoopSources } from './pytest-sources'
import {
  buffersAreDirty,
  clearVerification as clearEvidence,
  emptyVerification,
  evidenceCoversWorkspace,
  noteWorkspaceEdit,
  recordExec,
  type CommandDisposition,
  type PytestLoopSources,
  type VerificationState,
} from './verification'

type IdeState = {
  ready: boolean
  entries: Record<string, DirEntry[]>
  expanded: Record<string, boolean>
  tabs: string[]
  activePath: string | null
  buffers: Record<string, BufferState>
  externalToken: number
  cursorLine: number
  cursorCol: number
  selection: SelectionState | null
  wrap: boolean
  sidebarOpen: boolean
  agentOpen: boolean
  terminalOpen: boolean
  terminalMode: 'ax' | 'ps'
  sidebarWidth: number
  agentWidth: number
  terminalHeight: number
  palette: null | 'command' | 'files' | 'find'
  reveal: null | { path: string; line: number; column: number; length: number; token: number }
  /** Scroll target in the file tree. Separate from editor `reveal`, and not set by `openPath`. */
  treeReveal: null | { path: string; token: number }
  settingsOpen: boolean
  sessions: Session[]
  activeSessionId: string
  settings: IdeSettings
  running: boolean
  liveRate: number
  status: string
  inlineRequest: number
  agentFocus: number
  terminalFocus: number
  review: ReviewState | null
  diff: { path: string; before: string; after: string } | null
  pendingPs: PendingCommand | null
  undo: TurnCheckpoint[]
  /** Previous user text from a recovery. Not persisted, and never sent by itself. */
  recoveryDraft: null | { token: number; text: string; images: boolean }
  composer: TreeComposer | null
  workspaceEpoch: number
  /** In-memory execution evidence. Never persisted. */
  verification: VerificationState
  leavePrompt: null | { paths: string[]; reason: LeaveReason; resolve: (choice: LeaveChoice) => void }
  projectPrompt: null | { parentLabel: string; value: string; error: string; resolve: (name: string | null) => void }
  /** Dirty buffer whose disk copy changed outside the editor. Stay is the safe choice. */
  diskPrompt: null | { paths: string[]; resolve: (choice: DiskChoice) => void }
  boot: () => Promise<void>
  refreshDir: (dir: string) => Promise<void>
  toggleDir: (dir: string) => Promise<void>
  openPath: (path: string, focus?: { keepPalette?: boolean; reveal?: { line: number; column: number; length: number } }) => Promise<void>
  revealInSidebar: (path?: string | null) => Promise<void>
  closeTab: (path: string) => Promise<void>
  closeSavedTabs: () => Promise<void>
  closeOtherTabs: (path: string) => Promise<void>
  closeAllTabs: () => Promise<void>
  save: () => Promise<void>
  saveAll: () => Promise<boolean>
  onUserEdit: (path: string, content: string) => void
  setCursor: (line: number, column: number) => void
  setSelection: (selection: SelectionState | null) => void
  /** False when the turn is refused before it starts. True once it has started. */
  send: (text: string, mentions: string[], mode?: PromptMode, images?: readonly string[]) => Promise<boolean>
  /** Send the failed completion again. False when there is nothing to retry or the budget blocks it. */
  retryRequest: () => Promise<boolean>
  /** Resume a turn that paused on the round cap or a budget cap. False when there is nothing to continue or the budget still blocks it. */
  continueTurn: () => Promise<boolean>
  recordUsage: (usage: TokenUsage, seconds: number, kind: 'agent' | 'edit') => void
  stop: () => void
  undoAgent: () => Promise<void>
  clearRecoveryDraft: () => void
  newSession: () => void
  selectSession: (id: string) => void
  deleteSession: (id: string) => void
  updateSettings: (patch: Partial<IdeSettings>) => void
  setPalette: (palette: IdeState['palette']) => void
  setSettingsOpen: (open: boolean) => void
  toggleSidebar: () => void
  toggleAgent: () => void
  toggleTerminal: () => void
  setTerminalMode: (mode: 'ax' | 'ps') => void
  setWrap: (wrap: boolean) => void
  resizeSidebar: (width: number) => void
  resizeAgent: (width: number) => void
  resizeTerminal: (height: number) => void
  askInline: () => void
  focusAgent: () => void
  focusTerminal: () => void
  openFolder: () => Promise<void>
  newProject: () => Promise<void>
  resetSample: () => Promise<void>
  answerLeave: (choice: LeaveChoice) => void
  askToLeave: (paths: string[], reason: LeaveReason) => Promise<LeaveChoice>
  discardUnsaved: () => void
  setProjectName: (value: string) => void
  submitProjectName: () => void
  cancelProjectName: () => void
  answerDisk: (choice: DiskChoice) => void
  commitLayout: () => void
  createEntry: (kind: 'file' | 'dir', dir: string) => Promise<void>
  startRename: (path: string) => void
  setComposerValue: (value: string) => void
  commitComposer: () => Promise<void>
  cancelComposer: () => void
  deletePath: (path: string) => Promise<void>
  showDiff: (edit: EditRecord) => void
  clearDiff: () => void
  clearVerification: () => void
  setStatus: (text: string) => void
}

let inflight: AbortController | null = null
/** Set for the moment between accepting a send and marking the turn running. */
let sendStarting = false
/** One recovery at a time. A second click must not apply the same checkpoint twice. */
let recoveryInflight = false
let recoveryToken = 0
let persistTimer = 0
/** One dirty-tab prompt at a time. A second close while it is open, or while its save is still writing, must not discard. */
const tabCloseInflight = new Set<string>()
/** Close saved, close others, or close all. A second batch must not stack another sheet or discard under the first. */
let batchTabsInflight = false
/** One sidebar delete at a time. A second delete while the sheet is open must not delete or discard. */
let deleteInflight = false
/** Delete sheet opened by an agent or Ax mutation. Stop and a workspace switch cancel only that one. */
let mutationLeave = false
/** User saves in flight. Disk sync must not reload a buffer this write is about to mark. */
let saveInflight = 0
let saveGeneration = 0
/** Coalesce overlapping syncs, and drop a sync that outlived its workspace. */
let diskSyncRunning = false
let diskSyncQueued = false
let diskSyncRun = 0
let diskEpoch = 0
/** Disk text the user chose to keep editing over. A later explicit save may write that version. */
const diskAck = new Map<string, string>()
/**
 * While a command's own disk sync is flushing, file changes it observed must not move
 * `editEpoch`. Editor keystrokes still do: those are a different source.
 */
let attributeDiskToCommand = 0

function session(): Session {
  return { id: crypto.randomUUID(), title: '新对话', messages: [], transcript: [], updatedAt: Date.now() }
}

export function workspaceIo(signal: AbortSignal): AxIo {
  const workspace = currentWorkspace()
  return {
    list: (dir) => workspace.list(dir),
    listAll: () => workspace.listAll(),
    read: (path) => readLive(path),
    write: (path, content) => acceptWrite(path, content),
    remove: (path) => acceptRemove(path),
    rename: (from, to) => acceptRename(workspace, from, to),
    mkdir: async (path) => {
      await workspace.mkdir(path)
      await useIde.getState().refreshDir(parentPath(path))
    },
    exec: (command, execSignal = signal) => executeCommand(command, execSignal),
  }
}

async function readLive(path: string): Promise<string> {
  const buffer = useIde.getState().buffers[path]
  if (buffer) return buffer.content
  return currentWorkspace().read(path)
}

async function mentionFiles(paths: readonly string[]): Promise<MentionFile[]> {
  const files: MentionFile[] = []
  for (const path of paths) {
    try {
      files.push({ path, content: await readLive(path) })
    } catch {
      files.push({ path, content: null })
    }
  }
  return files
}

async function acceptWrite(path: string, content: string) {
  const before = await readLive(path).catch(() => '')
  const dirty = bufferDirty(path)
  // A clean file still follows autoApply. A dirty buffer is asked even when auto-apply is on,
  // unless the write is exactly the unsaved text (that only persists it).
  if (writeNeedsReview(useIde.getState().settings.autoApply, before, content, dirty)) {
    const accepted = await askReview(path, before, content)
    if (!accepted) throw new Error('rejected')
  }
  await writeThrough(path, content)
}

function writeNeedsReview(autoApply: boolean, before: string, content: string, dirty: boolean): boolean {
  if (before === content) return false
  if (!autoApply) return true
  return dirty
}

function bufferDirty(path: string): boolean {
  const buffer = useIde.getState().buffers[path]
  return Boolean(buffer && buffer.content !== buffer.saved)
}

async function askReview(path: string, before: string, after: string): Promise<boolean> {
  if (useIde.getState().review) return false
  const accepted = await new Promise<boolean>((resolve) => {
    useIde.setState({ review: { path, before, after, resolve } })
  })
  useIde.setState({ review: null })
  return accepted
}

/**
 * `rm` of a dirty file or folder. The delete sheet already explains that unsaved text would be dropped.
 * A content diff would look like emptying the file, and a folder is more than one buffer.
 * Cancel leaves the buffer and the disk copy alone and reports `rejected`.
 */
async function acceptRemove(path: string) {
  const dirty = dirtyUnder(useIde.getState().buffers, path)
  if (dirty.length > 0 && !(await confirmDirtyDelete(dirty))) throw new Error('rejected')
  await removeThrough(path)
}

async function confirmDirtyDelete(paths: string[]): Promise<boolean> {
  if (useIde.getState().leavePrompt) return false
  mutationLeave = true
  try {
    const choice = await useIde.getState().askToLeave(paths, 'delete')
    return deleteGuardDecision(choice) === 'delete'
  } finally {
    mutationLeave = false
  }
}

/**
 * Move, then keep the moved buffers when they land on an open path.
 * A destination dirty buffer is a real diff, so it uses the write review.
 * A dirty source whose text moves with the file is not a diff, so it is not asked.
 * A destination that already exists on disk fails in `rename` and never touches buffers.
 */
async function acceptRename(workspace: Workspace, from: string, to: string) {
  const losses = dirtyRenameLosses(from, to)
  if (losses.length > 0 && !(await renameBlockedByExisting(from, to))) {
    for (const loss of losses) {
      const accepted = await askReview(loss.path, loss.before, loss.after)
      if (!accepted) throw new Error('rejected')
    }
  }
  await workspace.rename(from, to)
  noteVerificationEdit([from, to])
  moveOpenFiles(from, to, true)
  await useIde.getState().refreshDir(parentPath(from))
  await useIde.getState().refreshDir(parentPath(to))
}

async function renameBlockedByExisting(from: string, to: string): Promise<boolean> {
  if (caseOnlyChange(from, to)) return false
  try {
    return await currentWorkspace().exists(to)
  } catch {
    return false
  }
}

/** Keep tabs, the active file and unsaved buffers pointing at the right place after a rename or move. */
function moveOpenFiles(from: string, to: string, preferMoved = false) {
  const remap = (path: string) => (path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : path)
  useIde.setState((state) => ({
    tabs: preferMoved ? uniquePaths(state.tabs.map(remap)) : state.tabs.map(remap),
    activePath: state.activePath ? remap(state.activePath) : null,
    buffers: preferMoved ? preferMovedBuffers(state.buffers, from, to) : renameBuffer(state.buffers, from, to),
    expanded: Object.fromEntries(Object.entries(state.expanded).map(([path, open]) => [remap(path), open])),
  }))
}

async function removeThrough(path: string) {
  await currentWorkspace().remove(path)
  noteVerificationEdit(path)
  useIde.setState((state) => {
    const gone = (item: string) => item === path || item.startsWith(`${path}/`)
    const tabs = state.tabs.filter((item) => !gone(item))
    const buffers = Object.fromEntries(Object.entries(state.buffers).filter(([key]) => !gone(key)))
    const activePath = state.activePath && gone(state.activePath) ? (tabs.at(-1) ?? null) : state.activePath
    return { tabs, buffers, activePath, externalToken: state.externalToken + 1 }
  })
  await useIde.getState().refreshDir(parentPath(path))
  schedulePersist()
}

async function createFileThrough(path: string, content: string) {
  await currentWorkspace().createFile(path, content)
  noteVerificationEdit(path)
  const state = useIde.getState()
  const buffers = { ...state.buffers }
  if (buffers[path] || state.tabs.includes(path)) buffers[path] = { content, saved: content }
  useIde.setState({ buffers, externalToken: state.externalToken + 1 })
  await state.refreshDir(parentPath(path))
  if (parentPath(path) !== '') await state.refreshDir('')
  schedulePersist()
}

async function writeThrough(path: string, content: string) {
  await currentWorkspace().write(path, content)
  noteVerificationEdit(path)
  const state = useIde.getState()
  const buffers = { ...state.buffers }
  if (buffers[path] || state.tabs.includes(path)) buffers[path] = { content, saved: content }
  useIde.setState({ buffers, externalToken: state.externalToken + 1 })
  await state.refreshDir(parentPath(path))
  if (parentPath(path) !== '') await state.refreshDir('')
  schedulePersist()
}

function rememberTurn(checkpoint: TurnCheckpoint) {
  if (!useIde.getState().sessions.some((item) => item.id === checkpoint.sessionId)) return
  useIde.setState((state) => ({ undo: [...state.undo, checkpoint].slice(-20) }))
}

/** Add files a retry wrote onto the original send's checkpoint. Usage, messages, and transcript stay at the pre-send snapshot. */
function noteResumeEffects(sessionId: string, edits: readonly EditRecord[], shell: boolean) {
  if (!edits.length && !shell) return
  useIde.setState((state) => {
    const found = latestForSession(state.undo, sessionId)
    if (!found) return {}
    const next: TurnCheckpoint = {
      ...found.checkpoint,
      edits: edits.length ? [...found.checkpoint.edits, ...edits] : found.checkpoint.edits,
      shell: found.checkpoint.shell || shell,
    }
    return { undo: state.undo.map((item, index) => (index === found.index ? next : item)) }
  })
}

function applyTurnUpdate(sessionId: string, assistantId: string, echoed: Set<string>, update: TurnUpdate) {
  const { content, tools, liveRate, settled } = update
  patchSession(sessionId, (item) => ({
    ...item,
    messages: item.messages.map((message) => (message.id === assistantId ? { ...message, content, tools } : message)),
    usage: settled ? mergeUsage(item.usage ?? emptyUsage, settled.usage, settled.seconds, 'agent') : item.usage,
  }))
  if (settled) {
    const rate = settled.usage.completionTokens > 0 && settled.seconds > 0 ? settled.usage.completionTokens / settled.seconds : 0
    if (rate > 0) useIde.setState({ liveRate: rate })
  } else if (liveRate && liveRate > 0) {
    useIde.setState({ liveRate })
  }
  for (const tool of tools) {
    if (tool.status === 'running' || echoed.has(tool.id)) continue
    echoed.add(tool.id)
    pushTerminal(`\x1b[90m· agent\x1b[0m\r\n${toTerm(colorize(tool.script))}\r\n${toTerm(colorize(tool.output))}\r\n`)
  }
}

function publishTurn(sessionId: string, assistantId: string, finished: TurnResult, mode: PromptMode) {
  const failure = finished.error ? describeFailure(finished.error, useIde.getState().settings.baseUrl) : ''
  const note = failure || (finished.stopped === 'aborted' ? '已停止' : '')
  const pause = !failure && (finished.stopped === 'rounds' || finished.stopped === 'budget')
  patchSession(sessionId, (item) => ({
    ...item,
    transcript: withoutSystem(finished.transcript),
    updatedAt: Date.now(),
    messages: item.messages.some((entry) => entry.id === assistantId && (note || pause || entry.retryable || entry.failure || entry.continuable))
      ? item.messages.map((entry) => (entry.id === assistantId ? withTurnEnding(entry, finished, mode, failure, note) : entry))
      : item.messages,
  }))
}

function withTurnEnding(message: UiMessage, finished: TurnResult, mode: PromptMode, failure: string, note: string): UiMessage {
  const content = note ? (message.content ? `${message.content}\n\n_${note}_` : note) : message.content
  const { failure: _failure, retryable: _retryable, requestsSent: _requestsSent, promptMode: _promptMode, continuable: _continuable, ...rest } = message
  if (!failure && (finished.stopped === 'rounds' || finished.stopped === 'budget')) {
    return { ...rest, content, continuable: true, requestsSent: finished.requestsSent, promptMode: mode }
  }
  if (!failure) return { ...rest, content }
  return { ...rest, content, failure, retryable: true, requestsSent: finished.requestsSent, promptMode: mode }
}

function publishThrown(sessionId: string, assistantId: string, error: unknown, mode: PromptMode, signal: AbortSignal) {
  const aborted = signal.aborted || (error instanceof Error && error.name === 'AbortError')
  const failure = aborted ? '' : describeFailure(error, useIde.getState().settings.baseUrl)
  const note = failure || (aborted ? '已停止' : '')
  patchSession(sessionId, (item) => ({
    ...item,
    messages: item.messages.map((entry) => {
      if (entry.id !== assistantId) return entry
      const content = entry.content || note
      const { failure: _failure, retryable: _retryable, requestsSent: _requestsSent, promptMode: _promptMode, continuable: _continuable, ...rest } = entry
      if (!failure) return { ...rest, content }
      return { ...rest, content, failure, retryable: true, requestsSent: entry.requestsSent ?? 1, promptMode: mode }
    }),
  }))
}

function stripFailure(message: UiMessage): string {
  if (!message.failure) return message.content
  const marked = `\n\n_${message.failure}_`
  if (message.content.endsWith(marked)) return message.content.slice(0, -marked.length)
  if (message.content === message.failure) return ''
  return message.content
}

function storedRequests(message: UiMessage, transcript: readonly OaiMessage[]): number {
  if (typeof message.requestsSent === 'number' && Number.isFinite(message.requestsSent) && message.requestsSent >= 0) return message.requestsSent
  let lastUser = -1
  for (let index = 0; index < transcript.length; index += 1) {
    if (transcript[index]?.role === 'user') lastUser = index
  }
  let count = 0
  for (const item of transcript.slice(lastUser + 1)) {
    if (item.role === 'assistant') count += 1
  }
  return count + 1
}

function retryBudgetMessage(
  session: Session,
  requestsSent: number,
  mode: PromptMode,
  verification: VerificationState,
  transcript: readonly OaiMessage[] = session.transcript,
): string | null {
  const settings = useIde.getState().settings
  const usage = session.usage ?? emptyUsage
  const sessionTokens = usage.promptTokens + usage.completionTokens
  const payload = fittedPayload(transcript, mode, settings.contextWindow, verification, {
    maxRequests: settings.maxRequests,
    maxSessionTokens: settings.maxSessionTokens,
    requestsSent,
    sessionTokens,
  }, undefined, dirtyPaths(useIde.getState().buffers))
  const decision = checkBudget({
    maxRequests: settings.maxRequests,
    maxSessionTokens: settings.maxSessionTokens,
    requestsSent,
    sessionTokens,
    nextPromptTokens: estimateMessages(payload),
  })
  if (decision.ok) return null
  return budgetStopMessage(decision, settings)
}

type RecoveryApply = 'restored' | 'kept' | 'failed' | 'left' | 'unread'

async function readRecoveryDisk(paths: readonly string[]): Promise<Record<string, DiskText>> {
  const out: Record<string, DiskText> = {}
  for (const path of paths) out[path] = await readRecoveryFile(path)
  return out
}

async function readRecoveryFile(path: string): Promise<DiskText> {
  try {
    return await currentWorkspace().read(path)
  } catch {
    const there = await currentWorkspace().exists(path).catch(() => true)
    return there ? 'unreadable' : 'missing'
  }
}

function uniquePaths(paths: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const path of paths) {
    if (seen.has(path)) continue
    seen.add(path)
    out.push(path)
  }
  return out
}

async function applyRecoveryAction(action: Exclude<RecoveryAction, { type: 'leave' }>): Promise<RecoveryApply> {
  if (action.type === 'rename') return applyRecoveryRename(action.from, action.to)
  const live = await readRecoveryFile(action.path)
  if (live === 'unreadable') return 'unread'
  const target = action.type === 'write' ? action.content : 'missing'
  const already = live === target
  if (!already && live !== action.expectDisk) return 'left'
  let wrote = false
  if (!already) {
    try {
      if (action.type === 'write') await currentWorkspace().write(action.path, action.content)
      else await currentWorkspace().remove(action.path)
    } catch {
      return 'failed'
    }
    diskAck.delete(action.path)
    wrote = true
  }
  const editor = syncRecoveredBuffer(action)
  if (wrote || editor === 'changed') noteVerificationEdit(action.path)
  await refreshRecovered(action.path)
  if (editor === 'kept') return 'kept'
  return 'restored'
}

async function applyRecoveryRename(from: string, to: string): Promise<RecoveryApply> {
  const destBuffer = useIde.getState().buffers[to]
  if (destBuffer && destBuffer.content !== destBuffer.saved) return 'left'
  const sourceBuffer = useIde.getState().buffers[from]
  const kept = Boolean(sourceBuffer && sourceBuffer.content !== sourceBuffer.saved)
  const dest = await readRecoveryFile(to)
  if (dest === 'unreadable') return 'unread'
  if (dest !== 'missing' && from.toLowerCase() !== to.toLowerCase()) return 'left'
  try {
    await currentWorkspace().rename(from, to)
  } catch {
    return 'failed'
  }
  noteVerificationEdit([from, to])
  moveOpenFiles(from, to)
  await refreshRecovered(from)
  await refreshRecovered(to)
  return kept ? 'kept' : 'restored'
}

function syncRecoveredBuffer(action: Exclude<RecoveryAction, { type: 'leave' | 'rename' }>): 'kept' | 'changed' | 'none' {
  let result: 'kept' | 'changed' | 'none' = 'none'
  useIde.setState((state) => {
    const buffer = state.buffers[action.path]
    if (action.editor === 'absent') return {}
    if (action.editor === 'drop') {
      if (buffer && action.expectContent != null && buffer.content !== action.expectContent) {
        result = 'kept'
        return {}
      }
      if (!buffer && !state.tabs.includes(action.path)) return {}
      const tabs = state.tabs.filter((item) => item !== action.path)
      const buffers = { ...state.buffers }
      delete buffers[action.path]
      const activePath = state.activePath === action.path ? (tabs[tabs.length - 1] ?? null) : state.activePath
      result = 'changed'
      return { tabs, buffers, activePath, externalToken: state.externalToken + 1 }
    }
    if (!buffer) return {}
    const keepText = action.editor === 'keep' || buffer.content !== action.expectContent
    if (keepText) {
      if (action.type !== 'write') {
        result = 'kept'
        return {}
      }
      const next = { content: buffer.content, saved: action.content }
      if (buffer.content === next.content && buffer.saved === next.saved) {
        result = buffer.content === action.content ? 'none' : 'kept'
        return {}
      }
      result = buffer.content === action.content ? 'none' : 'kept'
      const contentChanged = buffer.content !== next.content
      return {
        buffers: { ...state.buffers, [action.path]: next },
        externalToken: contentChanged ? state.externalToken + 1 : state.externalToken,
      }
    }
    if (action.type !== 'write') return {}
    const next = { content: action.content, saved: action.content }
    if (buffer.content === next.content && buffer.saved === next.saved) return {}
    const contentChanged = buffer.content !== next.content
    result = 'changed'
    return {
      buffers: { ...state.buffers, [action.path]: next },
      externalToken: contentChanged ? state.externalToken + 1 : state.externalToken,
    }
  })
  return result
}

async function refreshRecovered(path: string) {
  const state = useIde.getState()
  await state.refreshDir(parentPath(path))
  if (parentPath(path) !== '') await state.refreshDir('')
}

async function executeCommand(command: string, signal: AbortSignal): Promise<{ code: number; output: string }> {
  const epoch = useIde.getState().workspaceEpoch
  if (signal.aborted) {
    recordEvidence(command, { code: 1, output: 'aborted' }, 'aborted', epoch, useIde.getState().verification.editEpoch)
    return { code: 1, output: 'aborted' }
  }
  if (useIde.getState().settings.confirmTerminal) {
    const accepted = await new Promise<boolean>((resolve) => {
      useIde.setState({ pendingPs: { command, resolve }, terminalOpen: true })
    })
    useIde.setState({ pendingPs: null })
    if (!accepted) {
      recordEvidence(command, { code: 1, output: 'rejected' }, 'rejected', epoch, useIde.getState().verification.editEpoch)
      return { code: 1, output: 'rejected' }
    }
  }
  // The approval belonged to this workspace. A switch during the prompt must not run it next door.
  if (useIde.getState().workspaceEpoch !== epoch) return { code: 1, output: 'aborted' }
  const editEpoch = useIde.getState().verification.editEpoch
  let result: { code: number; output: string } | undefined
  let disposition: 'ran' | 'aborted' = 'ran'
  let thrown: unknown
  try {
    result = await currentWorkspace().exec(command, signal)
    if (signal.aborted) {
      disposition = 'aborted'
      result = { code: 1, output: 'aborted' }
    }
    return result
  } catch (error) {
    thrown = error
    throw error
  } finally {
    await finishCommandEvidence(command, result, signal.aborted ? 'aborted' : disposition, epoch, editEpoch, thrown)
  }
}

/**
 * Sync first, then record, so files this command wrote are not a later edit.
 * A throw still records that the command did not finish, then propagates.
 * Rejected and aborted commands are recorded before this, or as aborted here.
 */
async function finishCommandEvidence(
  command: string,
  result: { code: number; output: string } | undefined,
  disposition: 'ran' | 'aborted',
  epoch: number,
  editEpoch: number,
  thrown?: unknown,
) {
  attributeDiskToCommand += 1
  try {
    await syncCommandDisk()
  } finally {
    attributeDiskToCommand -= 1
  }
  if (useIde.getState().workspaceEpoch !== epoch) return
  if (disposition === 'aborted') {
    recordEvidence(command, { code: 1, output: 'aborted' }, 'aborted', epoch, editEpoch)
    return
  }
  if (result) {
    recordEvidence(command, result, 'ran', epoch, editEpoch, await pytestSourcesFor(command))
    return
  }
  const unfinished = classifyUnfinishedExec(thrown)
  recordEvidence(command, { code: 1, output: unfinished.output }, unfinished.disposition, epoch, editEpoch, await pytestSourcesFor(command))
}

/**
 * Desktop exec rejects with "timeout", or that word, a newline, and captured output, when the safety cap fires.
 * Tauri passes that string through. Any other throw also has no exit code.
 */
function classifyUnfinishedExec(error: unknown): { disposition: 'timedOut' | 'incomplete'; output: string } {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const normalized = message.replace(/\r\n/g, '\n')
  if (normalized === 'timeout' || normalized.startsWith('timeout\n')) {
    return { disposition: 'timedOut', output: normalized.slice('timeout\n'.length) }
  }
  return { disposition: 'incomplete', output: message }
}

/**
 * The command's disk sync can land behind one that is already reading.
 * Wait until that follow-up has applied, while command writes are still attributed to the command.
 */
async function syncCommandDisk(): Promise<void> {
  await syncWorkspaceFromDisk().catch(() => undefined)
  while (diskSyncRunning || diskSyncQueued) {
    if (!diskSyncRunning && diskSyncQueued) {
      await syncWorkspaceFromDisk().catch(() => undefined)
      continue
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** Missing config or environment must not drop the command's own evidence. */
async function pytestSourcesFor(command: string): Promise<PytestLoopSources | undefined> {
  try {
    return await loadPytestLoopSources(command, currentWorkspace())
  } catch {
    return undefined
  }
}

function recordEvidence(
  command: string,
  result: { code: number; output: string },
  disposition: CommandDisposition,
  epoch: number,
  editEpoch: number,
  pytestSources?: PytestLoopSources,
) {
  try {
    const at = Date.now()
    useIde.setState((state) => {
      if (state.workspaceEpoch !== epoch) return {}
      const fresh = evidenceCoversWorkspace(editEpoch, state.verification.editEpoch, buffersAreDirty(state.buffers))
      const verification = recordExec(state.verification, {
        command,
        code: result.code,
        output: result.output,
        disposition,
        fresh,
        now: at,
        ...(pytestSources ? { pytestSources } : {}),
      })
      return verification === state.verification ? {} : { verification }
    })
  } catch {
    /* evidence must never break a command */
  }
}

function noteVerificationEdit(paths: string | readonly string[], source: 'edit' | 'disk' = 'edit') {
  const count = source === 'edit' || attributeDiskToCommand === 0
  useIde.setState((state) => {
    const verification = noteWorkspaceEdit(state.verification, paths, { count })
    return verification === state.verification ? {} : { verification }
  })
}

function schedulePersist() {
  if (typeof window === 'undefined') return
  if (persistTimer) window.clearTimeout(persistTimer)
  persistTimer = window.setTimeout(() => {
    persistTimer = 0
    writePersist()
  }, 250)
}

function flushPersist() {
  if (typeof window === 'undefined') return
  if (persistTimer) window.clearTimeout(persistTimer)
  persistTimer = 0
  writePersist()
}

/** Write now. The 250ms debounce would otherwise drop the last keystrokes on close or hide. */
export function flushPersistedState() {
  flushPersist()
}

let persistWindow: unknown = null

function bindUnloadPersist() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  if (persistWindow === window) return
  persistWindow = window
  window.addEventListener('pagehide', flushPersist)
  window.addEventListener('focus', onWindowFocus)
  document.addEventListener('visibilitychange', onDocumentVisibility)
}

function onDocumentVisibility() {
  if (typeof document === 'undefined') return
  if (document.visibilityState === 'hidden') {
    flushPersist()
    return
  }
  void syncWorkspaceFromDisk()
}

function onWindowFocus() {
  void syncWorkspaceFromDisk()
}

/**
 * Lay each draft over the file's saved text.
 * A path that cannot be read is skipped so one missing file does not drop the rest.
 */
export function applyDrafts(
  buffers: Record<string, BufferState>,
  drafts: Record<string, string>,
  baseline: ReadonlyMap<string, string>,
): { buffers: Record<string, BufferState>; loaded: string[]; missing: string[] } {
  const next: Record<string, BufferState> = { ...buffers }
  const loaded: string[] = []
  const missing: string[] = []
  for (const [path, content] of Object.entries(drafts)) {
    const saved = baseline.get(path)
    if (saved === undefined) {
      missing.push(path)
      continue
    }
    next[path] = { content, saved }
    loaded.push(path)
  }
  return { buffers: next, loaded, missing }
}

async function activePathAfterDrafts(previous: string | null, tabs: string[], fallback: string | null): Promise<string | null> {
  if (!previous || !tabs.includes(previous)) return fallback
  const readable = await currentWorkspace().read(previous).then(() => true, () => false)
  return readable ? previous : fallback
}

function writePersist() {
  if (typeof window === 'undefined') return
  const state = useIde.getState()
  const drafts: Record<string, string> = {}
  for (const [path, buffer] of Object.entries(state.buffers)) {
    if (buffer.content !== buffer.saved) drafts[path] = buffer.content
  }
  const memory = currentWorkspace()
  const data: Persisted = {
      version: 1,
      settings: state.settings,
      sessions: state.sessions.slice(-30).map(sessionForDisk),
      activeSessionId: state.activeSessionId,
      tabs: state.tabs,
      activePath: state.activePath,
      files: memory instanceof MemoryWorkspace ? memory.snapshot() : null,
      drafts,
      expanded: Object.entries(state.expanded).filter(([, open]) => open).map(([path]) => path),
      sidebarWidth: state.sidebarWidth,
      agentWidth: state.agentWidth,
      terminalHeight: state.terminalHeight,
      sidebarOpen: state.sidebarOpen,
      agentOpen: state.agentOpen,
      terminalOpen: state.terminalOpen,
      wrap: state.wrap,
      undo: prepareUndoForDisk(state.undo),
      workspaceKey: currentWorkspaceKey(),
    }
  savePersisted(data)
}

/** Desktop folders keep their path. The in-memory workspace has one stable marker. */
function currentWorkspaceKey(): string {
  const workspace = currentWorkspace()
  if (workspace instanceof DesktopWorkspace) return workspaceStorageKey(workspace.root)
  return MEMORY_WORKSPACE_KEY
}

/** Ancestor directories to expand so `path` is visible. A directory includes itself. Root is always included so its listing exists. */
function treeDirsFor(path: string, kind: 'file' | 'dir'): string[] {
  const dirs: string[] = []
  let current = kind === 'dir' ? path : parentPath(path)
  while (current) {
    dirs.unshift(current)
    current = parentPath(current)
  }
  dirs.unshift('')
  return dirs
}

function patchSession(id: string, recipe: (session: Session) => Session) {
  useIde.setState((state) => ({
    sessions: state.sessions.map((item) => (item.id === id ? recipe(item) : item)),
  }))
}

/** Run the rest of a turn that is already on screen. Does not append a user message or rerun `tools`. */
function launchResume(options: {
  sessionId: string
  assistantId: string
  mode: PromptMode
  transcript: readonly OaiMessage[]
  content: string
  tools: readonly ToolView[]
  requestsSent: number
  sessionTokens: number
  verification: VerificationState
}) {
  const priorIds = new Set(options.tools.map((tool) => tool.id))
  const controller = new AbortController()
  inflight = controller
  const echoed = new Set(priorIds)
  useIde.setState({ running: true, agentOpen: true, liveRate: 0 })
  void (async () => {
    let result: TurnResult | undefined
    try {
      const finished = await resumeTurn({
        settings: useIde.getState().settings,
        transcript: options.transcript,
        mode: options.mode,
        sessionTokens: options.sessionTokens,
        requestsSent: options.requestsSent,
        content: options.content,
        tools: options.tools,
        verification: options.verification,
        currentVerification: () => useIde.getState().verification,
        unsavedPaths: dirtyPaths(useIde.getState().buffers),
        currentUnsavedPaths: () => dirtyPaths(useIde.getState().buffers),
        signal: controller.signal,
        io: workspaceIo(controller.signal),
        onUpdate: (update) => applyTurnUpdate(options.sessionId, options.assistantId, echoed, update),
      })
      result = finished
      publishTurn(options.sessionId, options.assistantId, finished, options.mode)
    } catch (error) {
      publishThrown(options.sessionId, options.assistantId, error, options.mode, controller.signal)
    } finally {
      const fresh = result?.tools.filter((tool) => !priorIds.has(tool.id)) ?? []
      noteResumeEffects(options.sessionId, result?.edits ?? [], turnUsedShell(fresh))
      if (inflight === controller) inflight = null
      useIde.setState({ running: false })
      schedulePersist()
    }
  })()
}

export const useIde = create<IdeState>((set, get) => ({
  ready: false,
  entries: {},
  expanded: { '': true },
  tabs: [],
  activePath: null,
  buffers: {},
  externalToken: 0,
  cursorLine: 1,
  cursorCol: 1,
  selection: null,
  wrap: false,
  sidebarOpen: true,
  agentOpen: true,
  terminalOpen: true,
  terminalMode: 'ax',
  sidebarWidth: 248,
  agentWidth: 400,
  terminalHeight: 230,
  palette: null,
  reveal: null,
  treeReveal: null,
  settingsOpen: false,
  sessions: [],
  activeSessionId: '',
  settings: defaultSettings,
  running: false,
  liveRate: 0,
  status: '',
  inlineRequest: 0,
  agentFocus: 0,
  terminalFocus: 0,
  review: null,
  diff: null,
  pendingPs: null,
  undo: [],
  recoveryDraft: null,
  composer: null,
  workspaceEpoch: 0,
  verification: emptyVerification(),
  leavePrompt: null,
  projectPrompt: null,
  diskPrompt: null,
  boot: async () => {
    const saved = loadPersisted()
    const initial = session()
    let settings = saved?.settings ? { ...defaultSettings, ...saved.settings } : defaultSettings
    if (isDesktop()) {
      try {
        const folder = settings.folder || (await prepareSample(sampleFiles))
        settings = { ...settings, folder }
        setWorkspace(new DesktopWorkspace(folder, folder.replaceAll('\\', '/').endsWith('/lumen') ? 'lumen' : undefined))
      } catch {
        replaceWithSample()
      }
    } else if (saved?.files) {
      setWorkspace(new MemoryWorkspace(saved.files, settings.label || 'lumen'))
    }
    const sessions = saved?.sessions?.length ? saved.sessions : [initial]
    const activeSessionId = sessions.some((item) => item.id === saved?.activeSessionId) ? saved!.activeSessionId : sessions[0]!.id
    const expanded: Record<string, boolean> = { '': true }
    for (const path of saved?.expanded ?? ['src', 'tests']) expanded[path] = true
    set({
      ready: true,
      settings,
      sessions,
      activeSessionId,
      tabs: saved?.tabs ?? [],
      activePath: saved?.activePath ?? null,
      expanded,
      sidebarWidth: saved?.sidebarWidth ?? 248,
      agentWidth: saved?.agentWidth ?? 400,
      terminalHeight: saved?.terminalHeight ?? 230,
      sidebarOpen: saved?.sidebarOpen ?? true,
      agentOpen: saved?.agentOpen ?? true,
      terminalOpen: saved?.terminalOpen ?? true,
      wrap: saved?.wrap ?? false,
    })
    await get().refreshDir('')
    for (const path of Object.keys(expanded)) {
      if (path) await get().refreshDir(path).catch(() => undefined)
    }
    const drafts = saved?.drafts ?? {}
    const openTabs = get().tabs
    const previousActive = get().activePath
    const active = previousActive && openTabs.includes(previousActive) ? previousActive : null
    if (active) await get().openPath(active)
    else if (openTabs.length) await get().openPath(openTabs[openTabs.length - 1]!)
    else if (Object.keys(drafts).length === 0) {
      const first = await currentWorkspace().read('src/duration.js').then(() => 'src/duration.js').catch(() => '')
      if (first) await get().openPath(first)
    }
    // Inactive tabs have no buffer yet. Read every draft so a later click cannot replace it with the saved file.
    if (Object.keys(drafts).length) {
      const baseline = new Map<string, string>()
      const workspace = currentWorkspace()
      for (const path of Object.keys(drafts)) {
        const disk = await workspace.read(path).catch(() => undefined)
        if (disk !== undefined) baseline.set(path, disk)
      }
      const restored = applyDrafts(get().buffers, drafts, baseline)
      let tabs = get().tabs
      for (const path of restored.loaded) {
        if (!tabs.includes(path)) tabs = [...tabs, path]
      }
      const activePath = await activePathAfterDrafts(previousActive, openTabs, get().activePath)
      set((state) => ({
        buffers: restored.buffers,
        tabs,
        activePath,
        externalToken: restored.loaded.length ? state.externalToken + 1 : state.externalToken,
      }))
      if (restored.missing.length) get().setStatus(`未恢复 ${restored.missing.join('、')}，文件已经不在`)
    }
    const sessionIds = new Set(sessions.map((item) => item.id))
    set((state) => {
      const workspaceEpoch = state.workspaceEpoch + 1
      const undo = alignRestoredCheckpoints(readPersistedUndo(saved), saved?.workspaceKey, currentWorkspaceKey(), workspaceEpoch)
        .filter((item) => sessionIds.has(item.sessionId))
      return {
        workspaceEpoch,
        verification: clearEvidence(),
        undo,
      }
    })
    bindUnloadPersist()
    flushPersist()
  },
  refreshDir: async (dir) => {
    try {
      const items = await currentWorkspace().list(dir)
      set((state) => ({ entries: { ...state.entries, [dir]: items } }))
    } catch {
      set((state) => {
        const entries = { ...state.entries }
        delete entries[dir]
        return { entries }
      })
    }
  },
  toggleDir: async (dir) => {
    const open = !get().expanded[dir]
    set((state) => ({ expanded: { ...state.expanded, [dir]: open } }))
    if (open) await get().refreshDir(dir)
    schedulePersist()
  },
  openPath: async (path, focus) => {
    try {
      const existing = get().buffers[path]
      const content = existing?.content ?? (await currentWorkspace().read(path))
      const saved = existing?.saved ?? content
      set((state) => ({
        buffers: { ...state.buffers, [path]: { content, saved } },
        tabs: state.tabs.includes(path) ? state.tabs : [...state.tabs, path],
        activePath: path,
        palette: focus?.keepPalette ? state.palette : null,
        reveal: focus?.reveal
          ? { path, line: focus.reveal.line, column: focus.reveal.column, length: focus.reveal.length, token: (state.reveal?.token ?? 0) + 1 }
          : state.reveal,
      }))
      schedulePersist()
    } catch {
      get().setStatus(`打不开 ${path}`)
    }
  },
  revealInSidebar: async (path) => {
    const requested = path ?? get().activePath
    if (!requested) {
      get().setStatus(NO_ACTIVE_FILE)
      return
    }
    let target: string
    try {
      target = normalizePath(requested)
    } catch (error) {
      get().setStatus(locateMessage(error, requested))
      return
    }
    if (!target) {
      get().setStatus(NO_ACTIVE_FILE)
      return
    }
    let kind: 'file' | 'dir'
    try {
      const located = await currentWorkspace().locate(target)
      kind = located.kind
      const relative = normalizePath(located.relative)
      if (relative) target = relative
    } catch (error) {
      get().setStatus(locateMessage(error, requested))
      return
    }
    const dirs = treeDirsFor(target, kind)
    for (const dir of dirs) await get().refreshDir(dir)
    set((state) => {
      const expanded = { ...state.expanded }
      for (const dir of dirs) expanded[dir] = true
      return {
        expanded,
        sidebarOpen: true,
        treeReveal: { path: target, token: (state.treeReveal?.token ?? 0) + 1 },
      }
    })
    schedulePersist()
    get().setStatus('已在侧边栏中显示')
  },
  closeTab: async (path) => {
    const buffer = get().buffers[path]
    if (!buffer || buffer.content === buffer.saved) {
      removeOpenTab(path)
      schedulePersist()
      return
    }
    // A quit, project switch, batch close, or another tab close already owns the sheet. Do not stack a second one.
    if (get().leavePrompt || tabCloseInflight.has(path) || batchTabsInflight) return
    tabCloseInflight.add(path)
    try {
      const choice = await get().askToLeave([path], 'tab')
      if (choice === 'save') {
        const current = get().buffers[path]
        if (!current) return
        const result = await writeBufferSnapshot(path, current.content)
        if (!result.ok) {
          await reportSnapshotFailure(result, path, 'leave')
          schedulePersist()
          return
        }
        get().setStatus('已保存')
        const latest = get().buffers[path]
        const clean = Boolean(latest && latest.content === latest.saved)
        if (closeGuardDecision([path], choice, clean) !== 'close') {
          schedulePersist()
          return
        }
      } else if (closeGuardDecision([path], choice) !== 'close') {
        return
      }
      removeOpenTab(path)
      // Write immediately so a restart cannot bring this closed file's draft back.
      flushPersist()
    } finally {
      tabCloseInflight.delete(path)
    }
  },
  closeSavedTabs: async () => {
    if (batchTabsBlocked()) return
    const dirty = new Set(dirtyTabsIn(get().tabs))
    const clean = get().tabs.filter((path) => !dirty.has(path))
    if (clean.length === 0) return
    batchTabsInflight = true
    try {
      for (const path of clean) removeOpenTab(path)
      flushPersist()
    } finally {
      batchTabsInflight = false
    }
  },
  closeOtherTabs: async (keep) => {
    if (batchTabsBlocked()) return
    if (!get().tabs.includes(keep)) return
    const others = get().tabs.filter((path) => path !== keep)
    if (others.length === 0) return
    batchTabsInflight = true
    try {
      await closeListedTabs(others)
    } finally {
      batchTabsInflight = false
    }
  },
  closeAllTabs: async () => {
    if (batchTabsBlocked()) return
    const paths = [...get().tabs]
    if (paths.length === 0) return
    batchTabsInflight = true
    try {
      await closeListedTabs(paths)
    } finally {
      batchTabsInflight = false
    }
  },
  save: async () => {
    const path = get().activePath
    const buffer = path ? get().buffers[path] : undefined
    if (!path || !buffer) return
    const result = await writeBufferSnapshot(path, buffer.content)
    if (!result.ok) {
      await reportSnapshotFailure(result, path, 'save')
      return
    }
    if (!result.reloaded) get().setStatus('已保存')
    schedulePersist()
  },
  saveAll: async () => {
    const paths = dirtyPaths(get().buffers)
    for (const path of paths) {
      const buffer = get().buffers[path]
      if (!buffer || buffer.content === buffer.saved) continue
      const result = await writeBufferSnapshot(path, buffer.content)
      if (!result.ok) {
        await reportSnapshotFailure(result, path, 'leave')
        schedulePersist()
        return false
      }
    }
    schedulePersist()
    get().setStatus('已保存')
    return true
  },
  onUserEdit: (path, content) => {
    const buffer = get().buffers[path]
    if (!buffer || buffer.content === content) return
    set((state) => ({ buffers: { ...state.buffers, [path]: { ...buffer, content } } }))
    noteVerificationEdit(path)
    schedulePersist()
  },
  setCursor: (cursorLine, cursorCol) => set({ cursorLine, cursorCol }),
  setSelection: (selection) => set({ selection }),
  send: async (text, mentions, mode, images) => {
    const vision = supportsVision(get().settings.model)
    const sendImages = vision ? (images ?? []).filter(isImageDataUrl) : []
    const trimmed = text.trim() || (sendImages.length ? '请看附图。' : '')
    if (!trimmed || get().running || sendStarting) return false
    sendStarting = true
    try {
      const notes = contextNotes({
        selection: get().selection,
        activePath: get().activePath,
        mentions: await mentionFiles(mentions),
      })
      const user = userContent(trimmed, notes)
      const resolvedMode = mode ?? (wantsFrontend(trimmed) ? 'frontend' : 'default')
      const sessionId = get().activeSessionId
      const session = get().sessions.find((item) => item.id === sessionId)
      const transcript = session?.transcript ?? []
      const usageAtSend = snapshotUsage(session?.usage)
      const sessionTokens = usageAtSend.promptTokens + usageAtSend.completionTokens
      const limits = { maxRequests: get().settings.maxRequests, maxSessionTokens: get().settings.maxSessionTokens }
      const verification = get().verification
      const unsavedPaths = dirtyPaths(get().buffers)
      const preview = buildRequestPreview({
        transcript,
        user,
        images: sendImages,
        model: get().settings.model,
        contextWindow: get().settings.contextWindow,
        mode: resolvedMode,
        verification,
        maxRequests: limits.maxRequests,
        maxSessionTokens: limits.maxSessionTokens,
        requestsSent: 0,
        sessionTokens,
        unsavedPaths,
      })
      const decision = checkBudget({
        ...limits,
        requestsSent: 0,
        sessionTokens,
        nextPromptTokens: preview.estimatedTokens,
      })
      if (!decision.ok) {
        get().setStatus(budgetStartMessage(decision, limits, sessionTokens, preview.estimatedTokens))
        return false
      }
      const priorMessages = [...(session?.messages ?? [])]
      const priorTranscript = [...transcript]
      const workspaceEpoch = get().workspaceEpoch
      const workspaceKey = currentWorkspaceKey()
      set({ recoveryDraft: null })
      const userMessage: UiMessage = {
        id: crypto.randomUUID(),
        role: 'user',
        content: trimmed,
        ...(sendImages.length ? { images: sendImages.length } : {}),
      }
      const assistantId = crypto.randomUUID()
      patchSession(sessionId, (item) => ({
        ...item,
        title: item.messages.length === 0 ? trimmed.slice(0, 32) : item.title,
        messages: [...item.messages, userMessage, { id: assistantId, role: 'assistant', content: '', tools: [] }],
        updatedAt: Date.now(),
      }))
      const controller = new AbortController()
      inflight = controller
      const echoed = new Set<string>()
      set({ running: true, agentOpen: true, liveRate: 0 })
      void (async () => {
        let result: TurnResult | undefined
        try {
          const finished = await runTurn({
            settings: get().settings,
            transcript,
            user,
            images: sendImages,
            mode: resolvedMode,
            sessionTokens,
            verification,
            currentVerification: () => get().verification,
            unsavedPaths,
            currentUnsavedPaths: () => dirtyPaths(get().buffers),
            signal: controller.signal,
            io: workspaceIo(controller.signal),
            onUpdate: (update) => applyTurnUpdate(sessionId, assistantId, echoed, update),
          })
          result = finished
          publishTurn(sessionId, assistantId, finished, resolvedMode)
        } catch (error) {
          publishThrown(sessionId, assistantId, error, resolvedMode, controller.signal)
        } finally {
          rememberTurn({
            sessionId,
            workspaceEpoch,
            workspaceKey,
            messages: priorMessages,
            transcript: priorTranscript,
            prompt: trimmed,
            hadImages: sendImages.length > 0,
            shell: result ? turnUsedShell(result.tools) : false,
            edits: result?.edits ? [...result.edits] : [],
            usage: usageAtSend,
          })
          if (inflight === controller) inflight = null
          set({ running: false })
          schedulePersist()
        }
      })()
      return true
    } finally {
      sendStarting = false
    }
  },
  retryRequest: async () => {
    if (get().running || sendStarting || recoveryInflight) return false
    const sessionId = get().activeSessionId
    const session = get().sessions.find((item) => item.id === sessionId)
    const message = session?.messages.at(-1)
    if (!session || !message || message.role !== 'assistant' || !message.retryable) return false
    const mode = message.promptMode ?? (wantsFrontend([...session.messages].reverse().find((item) => item.role === 'user')?.content ?? '') ? 'frontend' : 'default')
    const requestsSent = storedRequests(message, session.transcript)
    const verification = get().verification
    const blocked = retryBudgetMessage(session, requestsSent, mode, verification)
    if (blocked) {
      get().setStatus(blocked)
      return false
    }
    const assistantId = message.id
    const priorContent = stripFailure(message)
    const priorTools = (message.tools ?? []).map((tool) => ({ ...tool }))
    const transcript = session.transcript.slice()
    const usage = session.usage ?? emptyUsage
    const sessionTokens = usage.promptTokens + usage.completionTokens
    sendStarting = true
    try {
      patchSession(sessionId, (item) => ({
        ...item,
        messages: item.messages.map((entry) => {
          if (entry.id !== assistantId) return entry
          const { failure: _failure, ...rest } = entry
          return { ...rest, content: priorContent }
        }),
      }))
      launchResume({
        sessionId,
        assistantId,
        mode,
        transcript,
        content: priorContent,
        tools: priorTools,
        requestsSent,
        sessionTokens,
        verification,
      })
      return true
    } finally {
      sendStarting = false
    }
  },
  continueTurn: async () => {
    if (get().running || sendStarting || recoveryInflight) return false
    const sessionId = get().activeSessionId
    const session = get().sessions.find((item) => item.id === sessionId)
    const message = session?.messages.at(-1)
    if (!session || !message || message.role !== 'assistant' || !message.continuable || message.retryable) return false
    const mode = message.promptMode ?? (wantsFrontend([...session.messages].reverse().find((item) => item.role === 'user')?.content ?? '') ? 'frontend' : 'default')
    const requestsSent = storedRequests(message, session.transcript)
    const verification = get().verification
    const transcript = transcriptBeforePause(session.transcript)
    const blocked = retryBudgetMessage(session, requestsSent, mode, verification, transcript)
    if (blocked) {
      get().setStatus(blocked)
      return false
    }
    const assistantId = message.id
    const priorTools = (message.tools ?? []).map((tool) => ({ ...tool }))
    const usage = session.usage ?? emptyUsage
    const sessionTokens = usage.promptTokens + usage.completionTokens
    sendStarting = true
    try {
      launchResume({
        sessionId,
        assistantId,
        mode,
        transcript,
        content: stripPauseNote(message.content),
        tools: priorTools,
        requestsSent,
        sessionTokens,
        verification,
      })
      return true
    } finally {
      sendStarting = false
    }
  },
  recordUsage: (usage, seconds, kind) => {
    const id = get().activeSessionId
    if (!id) return
    const rate = usage.completionTokens > 0 && seconds > 0 ? usage.completionTokens / seconds : 0
    patchSession(id, (item) => ({ ...item, usage: mergeUsage(item.usage ?? emptyUsage, usage, seconds, kind) }))
    if (rate > 0) set({ liveRate: rate })
  },
  stop: () => {
    // A pending diff review, dirty-delete sheet, or PowerShell confirmation would otherwise keep the aborted turn hanging.
    get().review?.resolve(false)
    if (mutationLeave) get().answerLeave('cancel')
    get().pendingPs?.resolve(false)
    inflight?.abort()
  },
  undoAgent: async () => {
    if (recoveryInflight) return
    if (get().running || sendStarting) {
      get().setStatus('Agent 还在运行，先停掉再恢复这一轮')
      return
    }
    const found = latestForSession(get().undo, get().activeSessionId)
    if (!found) {
      get().setStatus('没有可恢复的一轮')
      return
    }
    const { checkpoint, index } = found
    const session = get().sessions.find((item) => item.id === checkpoint.sessionId)
    const laterTurns = get().undo.slice(index + 1)
    set((state) => ({ undo: state.undo.filter((_, item) => item !== index) }))
    if (!session) {
      get().setStatus('这轮对话已经不在')
      return
    }
    recoveryInflight = true
    const kept: string[] = []
    const left: string[] = []
    const unread: string[] = []
    const failed: string[] = []
    let restoredFiles = false
    const restoredUsage = restoredSessionUsage(checkpoint.usage)
    const usageRewound = meterDropped(session.usage, restoredUsage)
    const projectChanged = !fileRestoreAllowed(checkpoint, { epoch: get().workspaceEpoch, key: currentWorkspaceKey() })
    try {
      if (!projectChanged && checkpoint.edits.length) {
        const later = laterTurns.filter((item) => sameCheckpointProject(item, checkpoint))
        const blocked = pathsBlockedByLaterTurns(later)
        const split = editsNotBlocked(checkpoint.edits, blocked)
        left.push(...split.left)
        if (split.keep.length) {
          const disk = await readRecoveryDisk(editPaths(split.keep))
          const plan = planFileRecovery(split.keep, get().buffers, disk)
          for (const action of plan.actions) {
            if (action.type === 'leave') {
              if (action.reason === 'unsaved') kept.push(action.path)
              else if (action.reason === 'unreadable') unread.push(action.path)
              else left.push(action.path)
              continue
            }
            const applied = await applyRecoveryAction(action)
            const path = action.type === 'rename' ? action.from : action.path
            if (applied === 'restored' || applied === 'kept') restoredFiles = true
            if (applied === 'kept') kept.push(path)
            else if (applied === 'failed') failed.push(path)
            else if (applied === 'unread') unread.push(path)
            else if (applied === 'left') left.push(path)
          }
        }
      }
    } finally {
      recoveryInflight = false
      patchSession(checkpoint.sessionId, (item) => ({
        ...item,
        messages: checkpoint.messages,
        transcript: checkpoint.transcript,
        title: checkpoint.messages.length === 0 ? '新对话' : item.title,
        updatedAt: Date.now(),
        usage: restoredUsage,
      }))
      const token = ++recoveryToken
      set({
        recoveryDraft: checkpoint.prompt ? { token, text: checkpoint.prompt, images: checkpoint.hadImages } : null,
        diff: null,
      })
      get().setStatus(describeRecovery({
        restoredFiles,
        kept: uniquePaths(kept),
        left: uniquePaths(left),
        unread: uniquePaths(unread),
        failed: uniquePaths(failed),
        shell: checkpoint.shell,
        projectChanged,
        hadImages: checkpoint.hadImages,
        usageRewound,
      }))
      schedulePersist()
    }
  },
  clearRecoveryDraft: () => set({ recoveryDraft: null }),
  newSession: () => {
    const created = session()
    set((state) => ({
      sessions: [...state.sessions, created],
      activeSessionId: created.id,
      agentFocus: state.agentFocus + 1,
      recoveryDraft: null,
    }))
    schedulePersist()
  },
  selectSession: (id) => {
    if (id === get().activeSessionId) return
    set({ activeSessionId: id, recoveryDraft: null })
    schedulePersist()
  },
  deleteSession: (id) => {
    set((state) => {
      const sessions = state.sessions.filter((item) => item.id !== id)
      const next = sessions.length ? sessions : [session()]
      return {
        sessions: next,
        activeSessionId: state.activeSessionId === id ? next[next.length - 1]!.id : state.activeSessionId,
        undo: state.undo.filter((item) => item.sessionId !== id),
        recoveryDraft: null,
      }
    })
    schedulePersist()
  },
  updateSettings: (patch) => {
    set((state) => ({ settings: { ...state.settings, ...patch } }))
    schedulePersist()
  },
  setPalette: (palette) => set({ palette }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  toggleSidebar: () => {
    set((state) => ({ sidebarOpen: !state.sidebarOpen }))
    schedulePersist()
  },
  toggleAgent: () => {
    set((state) => ({ agentOpen: !state.agentOpen }))
    schedulePersist()
  },
  toggleTerminal: () => {
    set((state) => ({ terminalOpen: !state.terminalOpen, terminalFocus: state.terminalFocus + (state.terminalOpen ? 0 : 1) }))
    schedulePersist()
  },
  setTerminalMode: (mode) => {
    if (mode === 'ps' && !isDesktop()) {
      get().setStatus('PowerShell 只在 Windows 桌面版里运行')
      set({ terminalOpen: true, terminalFocus: get().terminalFocus + 1 })
      return
    }
    set((state) => ({ terminalMode: mode, terminalOpen: true, terminalFocus: state.terminalFocus + 1 }))
  },
  setWrap: (wrap) => {
    set({ wrap })
    schedulePersist()
  },
  resizeSidebar: (sidebarWidth) => set({ sidebarWidth: clamp(sidebarWidth, 180, 460) }),
  resizeAgent: (agentWidth) => set({ agentWidth: clamp(agentWidth, 300, 640) }),
  resizeTerminal: (terminalHeight) => set({ terminalHeight: clamp(terminalHeight, 120, 520) }),
  askInline: () => set((state) => ({ inlineRequest: state.inlineRequest + 1 })),
  focusAgent: () => set((state) => ({ agentOpen: true, agentFocus: state.agentFocus + 1 })),
  focusTerminal: () => set((state) => ({ terminalOpen: true, terminalFocus: state.terminalFocus + 1 })),
  openFolder: async () => {
    if (blockRunning()) return
    if (!isDesktop()) {
      get().setStatus('打开文件夹需要 Windows 桌面版。这里可以新建一个内存项目。')
      return
    }
    if (!(await confirmDiscard())) return
    let picked: string | null
    try {
      picked = await pickDirectory('打开文件夹')
    } catch (error) {
      get().setStatus(error instanceof Error ? `打不开文件夹对话框：${error.message}` : '打不开文件夹对话框')
      return
    }
    if (!picked) return
    await adoptWorkspace(new DesktopWorkspace(picked, folderName(picked)), picked)
    get().setStatus(picked)
  },
  newProject: async () => {
    if (blockRunning()) return
    if (!(await confirmDiscard())) return
    if (isDesktop()) {
      let parent: string | null
      try {
        parent = await pickDirectory('选择新项目放在哪个文件夹')
      } catch (error) {
        get().setStatus(error instanceof Error ? `打不开文件夹对话框：${error.message}` : '打不开文件夹对话框')
        return
      }
      if (!parent) return
      let hint = ''
      for (;;) {
        const name = await askProjectName(folderName(parent), hint)
        if (!name) return
        try {
          const folder = await createProjectFolder(parent, name)
          await adoptWorkspace(new DesktopWorkspace(folder, name), folder)
          get().setStatus(`已创建 ${name}`)
          return
        } catch (error) {
          const message = createFailure(error)
          if (message === projectNameMessage('exists')) {
            hint = message
            continue
          }
          get().setStatus(message)
          return
        }
      }
    }
    const name = await askProjectName('浏览器预览', '')
    if (!name) return
    await adoptWorkspace(new MemoryWorkspace({}, name), null)
    get().setStatus(`已创建 ${name}。浏览器里的项目只在内存中，打开磁盘文件夹需要 Windows 桌面版。`)
  },
  resetSample: async () => {
    if (blockRunning()) return
    if (!(await confirmDiscard())) return
    abandonDiskSync()
    if (isDesktop()) {
      const folder = await prepareSample(sampleFiles, true)
      setWorkspace(new DesktopWorkspace(folder, 'lumen'))
      set((state) => ({
        settings: { ...state.settings, folder, label: 'lumen' },
        ...freshEditorState(),
        expanded: { '': true, src: true, tests: true },
        treeReveal: null,
        recoveryDraft: null,
        workspaceEpoch: state.workspaceEpoch + 1,
        verification: clearEvidence(),
      }))
    } else {
      replaceWithSample()
      set((state) => ({
        settings: { ...state.settings, folder: null, label: 'lumen' },
        ...freshEditorState(),
        expanded: { '': true, src: true, tests: true },
        treeReveal: null,
        recoveryDraft: null,
        workspaceEpoch: state.workspaceEpoch + 1,
        verification: clearEvidence(),
      }))
    }
    await get().refreshDir('')
    await get().refreshDir('src')
    await get().refreshDir('tests')
    await get().openPath('src/duration.js')
    get().setStatus('已重置示例项目 lumen')
  },
  answerLeave: (choice) => {
    const prompt = get().leavePrompt
    if (!prompt) return
    set({ leavePrompt: null })
    prompt.resolve(choice)
  },
  askToLeave: (paths, reason) => {
    // One sheet at a time. Replacing the open prompt would drop its resolver and could discard under it.
    if (get().leavePrompt) return Promise.resolve('cancel')
    return new Promise((resolve) => {
      set({ leavePrompt: { paths, reason, resolve } })
    })
  },
  discardUnsaved: () => {
    const changed: string[] = []
    set((state) => {
      const buffers = { ...state.buffers }
      for (const [path, buffer] of Object.entries(buffers)) {
        if (buffer.content === buffer.saved) continue
        buffers[path] = { ...buffer, content: buffer.saved }
        changed.push(path)
      }
      return { buffers, externalToken: state.externalToken + 1 }
    })
    if (changed.length) noteVerificationEdit(changed)
    flushPersist()
  },
  setProjectName: (value) => set((state) => (state.projectPrompt ? { projectPrompt: { ...state.projectPrompt, value, error: '' } } : {})),
  submitProjectName: () => {
    const prompt = get().projectPrompt
    if (!prompt) return
    const reason = projectNameError(prompt.value)
    if (reason) {
      set({ projectPrompt: { ...prompt, error: projectNameMessage(reason) } })
      return
    }
    set({ projectPrompt: null })
    prompt.resolve(prompt.value.trim())
  },
  cancelProjectName: () => {
    const prompt = get().projectPrompt
    if (!prompt) return
    set({ projectPrompt: null })
    prompt.resolve(null)
  },
  answerDisk: (choice) => {
    const prompt = get().diskPrompt
    if (!prompt) return
    set({ diskPrompt: null })
    prompt.resolve(choice)
  },
  commitLayout: () => schedulePersist(),
  createEntry: async (kind, dir) => {
    const listed = await currentWorkspace().list(dir).catch(() => get().entries[dir] ?? [])
    const taken = new Set<string>([
      ...listed.map((item) => item.name),
      ...childNames(dir, Object.keys(get().buffers)),
      ...childNames(dir, get().tabs),
    ])
    const prefix = dir ? `${dir}/` : ''
    let value = entryName(kind, taken)
    // exists() follows the filesystem, so Windows treats UNTITLED.JS and untitled.js as one path.
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const path = `${prefix}${value}`
      const occupied = editorHolds(path) || await currentWorkspace().exists(path).catch(() => false)
      if (!occupied) break
      taken.add(value)
      const next = entryName(kind, taken)
      if (next === value) break
      value = next
    }
    set({ composer: { kind, dir, value } })
  },
  startRename: (path) => set({ composer: { kind: 'rename', dir: parentPath(path), from: path, value: path.split('/').pop() ?? path } }),
  setComposerValue: (value) => set((state) => (state.composer ? { composer: { ...state.composer, value } } : {})),
  commitComposer: async () => {
    const composer = get().composer
    if (!composer) return
    const name = composer.value.trim().replaceAll('\\', '/')
    if (!name || name.includes('..')) {
      get().setStatus('名字不合法')
      return
    }
    const path = `${composer.dir ? `${composer.dir}/` : ''}${name}`
    if (composer.kind === 'rename' && composer.from === path) {
      set({ composer: null })
      return
    }
    // exists() follows the OS. On Windows, app.tsx and App.tsx are the same file, so the
    // check below would see the source and refuse a case-only rename. A different exact
    // path (the in-memory workspace can hold both a.js and A.js) still refuses.
    const renamingCase = composer.kind === 'rename' && !!composer.from && caseOnlyChange(composer.from, path)
    // write() replaces bytes on purpose. A new file, folder, or rename must not use that on a path that is already there.
    if (editorHolds(path)) {
      get().setStatus(NAME_TAKEN)
      return
    }
    try {
      if (!renamingCase && await currentWorkspace().exists(path)) {
        get().setStatus(NAME_TAKEN)
        return
      }
      if (composer.kind === 'file') {
        await createFileThrough(path, '')
        await get().openPath(path)
      } else if (composer.kind === 'dir') {
        await currentWorkspace().mkdir(path)
        await get().refreshDir(composer.dir)
        set((state) => ({ expanded: { ...state.expanded, [path]: true } }))
      } else if (composer.from) {
        await currentWorkspace().rename(composer.from, path)
        noteVerificationEdit([composer.from, path])
        moveOpenFiles(composer.from, path)
        await get().refreshDir(composer.dir)
      }
      set({ composer: null })
    } catch (error) {
      if (takenError(error)) {
        get().setStatus(NAME_TAKEN)
        return
      }
      get().setStatus(error instanceof Error ? error.message : '没有完成')
    }
  },
  cancelComposer: () => set({ composer: null }),
  deletePath: async (path) => {
    // Sidebar only. Agent and Ax rm call acceptRemove, which still ends in removeThrough.
    if (get().leavePrompt || deleteInflight) return
    const dirty = dirtyUnder(get().buffers, path)
    if (dirty.length === 0) {
      await deleteNow(path)
      return
    }
    deleteInflight = true
    try {
      let choice: LeaveChoice
      try {
        choice = await get().askToLeave(dirty, 'delete')
      } catch {
        return
      }
      // Save is not offered. If it arrives anyway, keep the file and the edits.
      if (deleteGuardDecision(choice) !== 'delete') return
      await deleteNow(path)
    } finally {
      deleteInflight = false
    }
  },
  showDiff: (diff) => set({ diff }),
  clearDiff: () => set({ diff: null, review: null }),
  clearVerification: () => set({ verification: clearEvidence() }),
  setStatus: (status) => {
    set({ status })
    if (typeof window === 'undefined') return
    window.setTimeout(() => {
      if (get().status === status) set({ status: '' })
    }, 2600)
  },
}))

function withoutEdits(item: Session): Session {
  return {
    ...item,
    messages: item.messages.map((message) => (message.tools?.some((tool) => tool.edits) ? { ...message, tools: message.tools.map(({ edits: _edits, ...tool }) => tool) } : message)),
  }
}

/** Picture bytes stay in the live transcript. The saved copy keeps the words, so a large image cannot push unsaved drafts out of local storage. */
function sessionForDisk(item: Session): Session {
  const session = withoutEdits(item)
  return { ...session, transcript: diskTranscript(session.transcript) }
}

function withoutSystem(messages: OaiMessage[]): OaiMessage[] {
  return messages.filter((message) => message.role !== 'system')
}

function renameBuffer(buffers: Record<string, BufferState>, from: string, to: string): Record<string, BufferState> {
  const next: Record<string, BufferState> = {}
  for (const [path, buffer] of Object.entries(buffers)) {
    if (path === from) next[to] = buffer
    else if (path.startsWith(`${from}/`)) next[to + path.slice(from.length)] = buffer
    else next[path] = buffer
  }
  return next
}

/** Moved buffers win, so a rename keeps the source text when it lands on another open path. */
function preferMovedBuffers(buffers: Record<string, BufferState>, from: string, to: string): Record<string, BufferState> {
  const stayed: Record<string, BufferState> = {}
  const moved: Record<string, BufferState> = {}
  for (const [path, buffer] of Object.entries(buffers)) {
    if (path === from || path.startsWith(`${from}/`)) moved[to + path.slice(from.length)] = buffer
    else stayed[path] = buffer
  }
  return { ...stayed, ...moved }
}

/** Dirty destination buffers whose visible text would be replaced by an open source. */
function dirtyRenameLosses(from: string, to: string): { path: string; before: string; after: string }[] {
  if (!from || from === to) return []
  const buffers = useIde.getState().buffers
  const incoming: Record<string, BufferState> = {}
  for (const [path, buffer] of Object.entries(buffers)) {
    if (path === from || path.startsWith(`${from}/`)) incoming[to + path.slice(from.length)] = buffer
  }
  const losses: { path: string; before: string; after: string }[] = []
  for (const [path, next] of Object.entries(incoming)) {
    const current = buffers[path]
    if (!current || current.content === current.saved || current.content === next.content) continue
    losses.push({ path, before: current.content, after: next.content })
  }
  losses.sort((left, right) => left.path.localeCompare(right.path))
  return losses
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

function editorHolds(path: string): boolean {
  const state = useIde.getState()
  return Boolean(state.buffers[path]) || state.tabs.includes(path)
}

/** Same path with different capitalization, such as `src/app.tsx` and `src/App.tsx`. */
function caseOnlyChange(from: string, to: string): boolean {
  return from !== to && from.toLowerCase() === to.toLowerCase()
}

function takenError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : '').toLowerCase()
  return message === 'exists' || message.includes('already exists') || message.includes('file exists')
}

function blockRunning(): boolean {
  if (!useIde.getState().running) return false
  useIde.getState().setStatus('Agent 还在运行，先停掉再换项目')
  return true
}

async function deleteNow(path: string) {
  try {
    await removeThrough(path)
  } catch (error) {
    useIde.getState().setStatus(error instanceof Error ? `删不掉：${error.message}` : '删不掉')
  }
}

function batchTabsBlocked(): boolean {
  return Boolean(useIde.getState().leavePrompt) || tabCloseInflight.size > 0 || batchTabsInflight
}

/** Dirty tabs in the given order. A missing buffer is clean, same as closeTab. */
function dirtyTabsIn(paths: readonly string[]): string[] {
  const buffers = useIde.getState().buffers
  return paths.filter((path) => {
    const buffer = buffers[path]
    return Boolean(buffer && buffer.content !== buffer.saved)
  })
}

/**
 * Close these tabs together.
 * When none of them are dirty, close them now. Otherwise one sheet lists only the dirty paths.
 * Cancel closes none of them. A failed save closes none of them and keeps every edit.
 * Save writes only these dirty snapshots, never a tab that is staying open.
 * A keystroke during that write keeps that one file open; the rest still close.
 */
async function closeListedTabs(paths: readonly string[]) {
  const dirty = dirtyTabsIn(paths)
  if (dirty.length === 0) {
    for (const path of paths) removeOpenTab(path)
    flushPersist()
    return
  }
  const choice = await useIde.getState().askToLeave(dirty, 'tab')
  if (choice === 'save') {
    for (const path of dirty) {
      const current = useIde.getState().buffers[path]
      if (!current || current.content === current.saved) continue
      const result = await writeBufferSnapshot(path, current.content)
      if (!result.ok) {
        await reportSnapshotFailure(result, path, 'leave')
        schedulePersist()
        return
      }
    }
    useIde.getState().setStatus('已保存')
    // A newer keystroke keeps that file open. Every other requested tab still closes.
    let closed = 0
    for (const path of paths) {
      const latest = useIde.getState().buffers[path]
      if (latest && latest.content !== latest.saved) continue
      removeOpenTab(path)
      closed += 1
    }
    if (closed > 0) flushPersist()
    else schedulePersist()
    return
  }
  if (closeGuardDecision(dirty, choice) !== 'close') return
  for (const path of paths) removeOpenTab(path)
  flushPersist()
}

function removeOpenTab(path: string) {
  useIde.setState((state) => {
    const tabs = state.tabs.filter((item) => item !== path)
    if (tabs.length === state.tabs.length && !state.buffers[path]) return {}
    const buffers = { ...state.buffers }
    delete buffers[path]
    const activePath = state.activePath === path ? (tabs[tabs.length - 1] ?? null) : state.activePath
    return { tabs, buffers, activePath }
  })
}

async function confirmDiscard(): Promise<boolean> {
  // A delete, quit, or tab sheet already owns the decision. Do not stack another one or clear it.
  if (useIde.getState().leavePrompt || deleteInflight) return false
  const dirty = dirtyPaths(useIde.getState().buffers)
  if (switchGate({ running: false, dirty, choice: null }) === 'proceed') return true
  const choice = await useIde.getState().askToLeave(dirty, 'switch')
  useIde.setState({ leavePrompt: null })
  if (choice === 'save') {
    const saved = await useIde.getState().saveAll()
    return switchGate({ running: false, dirty, choice, saved }) === 'proceed'
  }
  return switchGate({ running: false, dirty, choice }) === 'proceed'
}

type SnapshotWrite = { ok: true; reloaded?: boolean } | { ok: false; error: unknown; conflict?: boolean }

/** Write one snapshot. Later keystrokes stay dirty, matching save(). A disk change is not overwritten. */
async function writeBufferSnapshot(path: string, snapshot: string): Promise<SnapshotWrite> {
  const generation = saveGeneration
  saveInflight += 1
  try {
    const opened = useIde.getState().buffers[path]
    const looked = await readSnapshotDisk(path)
    if (generation !== saveGeneration) return { ok: false, error: new Error('aborted') }
    if (looked.missing && opened && opened.content === opened.saved && snapshot === opened.content) {
      useIde.getState().setStatus(`磁盘上已经没有 ${path}，没有用旧内容重新创建`)
      return { ok: true, reloaded: true }
    }
    const disk = looked.text
    if (disk !== undefined && opened && disk !== opened.saved && disk !== snapshot) {
      const latest = useIde.getState().buffers[path]
      const stillClean = Boolean(latest && latest.content === latest.saved && latest.content === opened.content && latest.saved === opened.saved)
      if (stillClean) {
        useIde.setState((state) => {
          const now = state.buffers[path]
          if (!now || now.content !== now.saved || now.content !== opened.content) return {}
          return {
            buffers: { ...state.buffers, [path]: { content: disk, saved: disk } },
            externalToken: state.externalToken + 1,
          }
        })
        diskAck.delete(path)
        noteVerificationEdit(path)
        useIde.getState().setStatus(`${path} 已在磁盘上更新，没有用旧内容覆盖`)
        return { ok: true, reloaded: true }
      }
      if (diskAck.get(path) !== disk) {
        useIde.getState().setStatus(`磁盘上的 ${path} 已更改，没有覆盖。未保存的修改还在。`)
        return { ok: false, conflict: true, error: new Error('磁盘上的文件已更改') }
      }
    }
    try {
      await currentWorkspace().write(path, snapshot)
    } catch (error) {
      return { ok: false, error }
    }
    if (generation !== saveGeneration) return { ok: true }
    diskAck.delete(path)
    if (opened?.saved !== snapshot) noteVerificationEdit(path)
    // The user may have kept typing while the write was in flight, so only mark what was written as saved.
    useIde.setState((state) => {
      const latest = state.buffers[path]
      return latest ? { buffers: { ...state.buffers, [path]: { ...latest, saved: snapshot } } } : {}
    })
    return { ok: true }
  } finally {
    if (generation === saveGeneration) saveInflight = Math.max(0, saveInflight - 1)
  }
}

async function readSnapshotDisk(path: string): Promise<{ text?: string; missing: boolean }> {
  try {
    return { text: await currentWorkspace().read(path), missing: false }
  } catch {
    const there = await currentWorkspace().exists(path).catch(() => true)
    return { missing: !there }
  }
}

async function reportSnapshotFailure(result: { error: unknown; conflict?: boolean }, path: string, style: 'save' | 'leave') {
  if (result.conflict) {
    await syncWorkspaceFromDisk()
    return
  }
  useIde.getState().setStatus(
    style === 'save'
      ? (result.error instanceof Error ? `没保存成功：${result.error.message}` : '没保存成功')
      : leaveSaveStatus(result.error, path),
  )
}

/**
 * Re-read the open tree and every open buffer. Never writes.
 * A second call while one is running is coalesced into one follow-up, so focus and visibility do not stack prompts.
 * A save, or an open leave / review / project / command sheet, skips this pass so it cannot race that write or stack a dialog.
 */
export async function syncWorkspaceFromDisk(): Promise<void> {
  if (!useIde.getState().ready) return
  if (diskSyncRunning) {
    diskSyncQueued = true
    return
  }
  const run = ++diskSyncRun
  const epoch = diskEpoch
  diskSyncRunning = true
  try {
    do {
      diskSyncQueued = false
      if (!diskSyncCurrent(epoch)) return
      if (diskSyncBlocked()) break
      await syncWorkspaceOnce(epoch)
    } while (diskSyncQueued && diskSyncCurrent(epoch))
  } finally {
    if (diskSyncRun === run) diskSyncRunning = false
  }
}

/** Drop an in-flight sync when the workspace itself is going away, or between tests. */
export function resetDiskSyncForTests() {
  diskSyncRun += 1
  diskSyncRunning = false
  diskSyncQueued = false
  saveGeneration += 1
  saveInflight = 0
  abandonDiskSync()
}

function abandonDiskSync() {
  diskEpoch += 1
  diskAck.clear()
  const prompt = useIde.getState().diskPrompt
  if (!prompt) return
  useIde.setState({ diskPrompt: null })
  prompt.resolve('stay')
}

function diskSyncCurrent(epoch: number): boolean {
  return epoch === diskEpoch && useIde.getState().ready
}

function diskSyncBlocked(): boolean {
  const state = useIde.getState()
  return saveInflight > 0 || Boolean(state.leavePrompt || state.projectPrompt || state.review || state.diskPrompt || state.pendingPs)
}

async function syncWorkspaceOnce(epoch: number): Promise<void> {
  if (!diskSyncCurrent(epoch)) return
  const workspace = currentWorkspace()
  const state = useIde.getState()
  const dirs = dirsToRefresh(state.entries, state.expanded)
  const paths = state.tabs.filter((path) => state.buffers[path])
  await Promise.all(dirs.map((dir) => refreshListed(workspace, epoch, dir)))
  if (!diskSyncCurrent(epoch) || currentWorkspace() !== workspace || diskSyncBlocked()) return
  const reads = await Promise.all(paths.map(async (path) => ({ path, disk: await readDisk(workspace, path) })))
  if (!diskSyncCurrent(epoch) || currentWorkspace() !== workspace || diskSyncBlocked()) return

  const seen = new Map<string, BufferState>()
  for (const path of paths) {
    const buffer = useIde.getState().buffers[path]
    if (buffer && useIde.getState().tabs.includes(path)) seen.set(path, buffer)
  }
  const reloaded: { path: string; text: string }[] = []
  const adopted: { path: string; text: string }[] = []
  const closing: string[] = []
  const missing: string[] = []
  const conflicts: { path: string; text: string }[] = []
  for (const read of reads) {
    if (read.disk === 'unreadable') continue
    const buffer = seen.get(read.path)
    if (!buffer) continue
    const decision = reconcileBuffer(buffer, read.disk, diskAck.get(read.path))
    if (decision.kind === 'reload') reloaded.push({ path: read.path, text: decision.text })
    else if (decision.kind === 'adopt') adopted.push({ path: read.path, text: decision.text })
    else if (decision.kind === 'close') closing.push(read.path)
    else if (decision.kind === 'missing') missing.push(read.path)
    else if (decision.kind === 'conflict') conflicts.push({ path: read.path, text: decision.text })
  }
  const applied = applyQuietDisk(reloaded, adopted, closing, seen)
  if (applied.reloaded.length || applied.closed.length) noteVerificationEdit([...applied.reloaded, ...applied.closed], 'disk')
  const liveConflicts = conflicts.filter((item) => bufferUntouched(item.path, seen))
  const liveMissing = missing.filter((path) => bufferUntouched(path, seen))

  if (liveConflicts.length === 0) {
    const notice = quietNotice(applied.reloaded, applied.closed, liveMissing, applied.adopted)
    if (notice) useIde.getState().setStatus(notice)
    if (applied.changed || liveMissing.length) schedulePersist()
    return
  }

  if (!diskSyncCurrent(epoch) || currentWorkspace() !== workspace || diskSyncBlocked()) {
    useIde.getState().setStatus(`磁盘上的 ${liveConflicts.map((item) => item.path).join('、')} 已更改，没有覆盖。未保存的修改还在。`)
    return
  }
  const choice = await askDiskConflict(liveConflicts.map((item) => item.path))
  if (!diskSyncCurrent(epoch) || currentWorkspace() !== workspace) return
  if (choice === 'blocked') {
    useIde.getState().setStatus(`磁盘上的 ${liveConflicts.map((item) => item.path).join('、')} 已更改，没有覆盖。未保存的修改还在。`)
    return
  }
  if (choice === 'stay') {
    for (const item of liveConflicts) {
      if (useIde.getState().buffers[item.path]) diskAck.set(item.path, item.text)
    }
    const kept = '已保留未保存的修改，没有写入磁盘'
    useIde.getState().setStatus(liveMissing.length ? `${kept}。磁盘上已经没有 ${liveMissing.join('、')}` : kept)
    schedulePersist()
    return
  }

  const texts = new Map<string, string>()
  const gone: string[] = []
  for (const item of liveConflicts) {
    const disk = await readDisk(workspace, item.path)
    if (!diskSyncCurrent(epoch) || currentWorkspace() !== workspace) return
    if (disk === 'unreadable') continue
    if (disk === undefined) {
      if (useIde.getState().buffers[item.path]) gone.push(item.path)
      continue
    }
    texts.set(item.path, disk)
  }
  if (texts.size) {
    const adoptedText = [...texts.keys()].filter((path) => useIde.getState().buffers[path])
    useIde.setState((current) => {
      const buffers = { ...current.buffers }
      let changed = false
      for (const [path, text] of texts) {
        if (!buffers[path]) continue
        buffers[path] = { content: text, saved: text }
        diskAck.delete(path)
        changed = true
      }
      return changed ? { buffers, externalToken: current.externalToken + 1 } : {}
    })
    if (adoptedText.length) noteVerificationEdit(adoptedText)
  }
  if (gone.length) useIde.getState().setStatus(`磁盘上已经没有 ${gone.join('、')}，未保存的修改还在`)
  else if (texts.size) useIde.getState().setStatus('已从磁盘重新加载')
  schedulePersist()
}

async function refreshListed(workspace: Workspace, epoch: number, dir: string) {
  let listed: DirEntry[] | null = null
  try {
    listed = await workspace.list(dir)
  } catch {
    listed = null
  }
  if (!diskSyncCurrent(epoch) || currentWorkspace() !== workspace) return
  if (!listed) {
    useIde.setState((state) => {
      if (!state.entries[dir]) return {}
      const entries = { ...state.entries }
      delete entries[dir]
      return { entries }
    })
    return
  }
  const items = listed
  useIde.setState((state) => ({ entries: { ...state.entries, [dir]: items } }))
}

/** `undefined` means the file is gone. `unreadable` means leave the buffer alone. */
async function readDisk(workspace: Workspace, path: string): Promise<string | undefined | 'unreadable'> {
  try {
    return await workspace.read(path)
  } catch {
    const there = await workspace.exists(path).catch(() => true)
    return there ? 'unreadable' : undefined
  }
}

function bufferUntouched(path: string, seen: Map<string, { content: string; saved: string }>): boolean {
  const prior = seen.get(path)
  const buffer = useIde.getState().buffers[path]
  return Boolean(prior && buffer && buffer.content === prior.content && buffer.saved === prior.saved)
}

function applyQuietDisk(
  reloaded: { path: string; text: string }[],
  adopted: { path: string; text: string }[],
  closing: string[],
  seen: Map<string, { content: string; saved: string }>,
): { changed: boolean; reloaded: string[]; adopted: string[]; closed: string[] } {
  const didReload: string[] = []
  const didAdopt: string[] = []
  const didClose: string[] = []
  if (reloaded.length === 0 && adopted.length === 0 && closing.length === 0) {
    return { changed: false, reloaded: didReload, adopted: didAdopt, closed: didClose }
  }
  useIde.setState((current) => {
    let buffers = current.buffers
    let tabs = current.tabs
    let activePath = current.activePath
    let contentChanged = false
    let changed = false
    const ensure = () => {
      if (buffers === current.buffers) buffers = { ...buffers }
    }
    for (const item of reloaded) {
      if (!bufferStill(buffers[item.path], seen.get(item.path))) continue
      ensure()
      buffers[item.path] = { content: item.text, saved: item.text }
      diskAck.delete(item.path)
      didReload.push(item.path)
      changed = true
      contentChanged = true
    }
    for (const item of adopted) {
      const buffer = buffers[item.path]
      if (!buffer || !bufferStill(buffer, seen.get(item.path))) continue
      ensure()
      buffers[item.path] = { content: buffer.content, saved: item.text }
      diskAck.delete(item.path)
      didAdopt.push(item.path)
      changed = true
    }
    const drop = closing.filter((path) => bufferStill(buffers[path], seen.get(path)))
    if (drop.length) {
      const gone = new Set(drop)
      tabs = tabs.filter((path) => !gone.has(path))
      ensure()
      for (const path of drop) {
        delete buffers[path]
        diskAck.delete(path)
        didClose.push(path)
      }
      if (activePath && gone.has(activePath)) activePath = tabs[tabs.length - 1] ?? null
      changed = true
      contentChanged = true
    }
    if (!changed) return {}
    return {
      buffers,
      tabs,
      activePath,
      externalToken: contentChanged ? current.externalToken + 1 : current.externalToken,
    }
  })
  return { changed: didReload.length + didAdopt.length + didClose.length > 0, reloaded: didReload, adopted: didAdopt, closed: didClose }
}

function bufferStill(buffer: { content: string; saved: string } | undefined, prior: { content: string; saved: string } | undefined): boolean {
  return Boolean(buffer && prior && buffer.content === prior.content && buffer.saved === prior.saved)
}

function quietNotice(reloaded: string[], closed: string[], missing: string[], adopted: string[]): string | null {
  if (missing.length) return `磁盘上已经没有 ${missing.join('、')}，未保存的修改还在`
  if (closed.length && reloaded.length === 0) {
    return closed.length === 1 ? `已关闭 ${closed[0]}，文件已经不在` : `已关闭 ${closed.join('、')}，文件已经不在`
  }
  if (reloaded.length && closed.length === 0) {
    return reloaded.length === 1 ? `已从磁盘更新 ${reloaded[0]}` : `已从磁盘更新 ${reloaded.join('、')}`
  }
  if (reloaded.length || closed.length) return '已从磁盘更新'
  if (adopted.length) return '已与磁盘一致'
  return null
}

function askDiskConflict(paths: string[]): Promise<DiskChoice | 'blocked'> {
  const state = useIde.getState()
  if (state.diskPrompt || state.leavePrompt || state.projectPrompt || state.review || state.pendingPs) return Promise.resolve('blocked')
  return new Promise((resolve) => {
    useIde.setState({ diskPrompt: { paths, resolve } })
  })
}

function leaveSaveStatus(error: unknown, path: string): string {
  const detail = error instanceof Error ? error.message : ''
  return detail ? `没保存成功：${path}，${detail}。修改还在。` : `没保存成功：${path}。修改还在。`
}

function askProjectName(parentLabel: string, error: string): Promise<string | null> {
  return new Promise((resolve) => {
    useIde.setState({ projectPrompt: { parentLabel, value: '', error, resolve } })
  })
}

async function adoptWorkspace(workspace: Workspace, folder: string | null) {
  abandonDiskSync()
  const state = useIde.getState()
  state.review?.resolve(false)
  if (mutationLeave) state.answerLeave('cancel')
  state.pendingPs?.resolve(false)
  setWorkspace(workspace)
  useIde.setState((current) => ({
    settings: { ...current.settings, folder, label: workspace.label },
    ...freshEditorState(),
    review: null,
    pendingPs: null,
    diskPrompt: null,
    recoveryDraft: null,
    palette: null,
    reveal: null,
    treeReveal: null,
    externalToken: current.externalToken + 1,
    workspaceEpoch: current.workspaceEpoch + 1,
    verification: clearEvidence(),
  }))
  await useIde.getState().refreshDir('')
  schedulePersist()
}

function createFailure(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  if (text.includes('exists')) return projectNameMessage('exists')
  if (text.includes('permission')) return projectNameMessage('permission')
  if (text.includes('parent')) return projectNameMessage('parent')
  if (text.includes('invalid') || text.includes('empty')) return projectNameMessage('invalid')
  return `没能创建项目：${text}`
}
