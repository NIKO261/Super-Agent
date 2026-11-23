import { diskTranscript } from '../agent/images'
import type { EditRecord } from '../ax/run'
import { snapshotUsage, type TurnCheckpoint } from './turn-recovery'
import type { Persisted, UiMessage } from './types'

const KEY = 'super-agent.v1'
const RECENT_STEPS = [20, 10, 5, 1]
const UNDO_CAP = 20

export function loadPersisted(): Persisted | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Persisted
    if (parsed.version !== 1) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Save the blob. A full disk must not take the editor down.
 * When the undo stack itself does not fit, keep the newest checkpoints,
 * and prefer the active session's turns over dropping every checkpoint.
 */
export function savePersisted(data: Persisted) {
  if (typeof localStorage === 'undefined') return
  for (const undo of undoSavePlan(data.undo, data.activeSessionId)) {
    try {
      localStorage.setItem(KEY, JSON.stringify(blobWithUndo(data, undo)))
      return
    } catch {
      /* quota: try a shorter stack before giving up */
    }
  }
}

/** Checkpoints for disk: no image bytes, no tool edit payloads. The live stack is not mutated. */
export function prepareUndoForDisk(undo: readonly TurnCheckpoint[]): TurnCheckpoint[] {
  return undo.slice(-UNDO_CAP).map(checkpointForDisk)
}

/**
 * A missing or unusable `undo` field is an empty stack. At most the last 20 survive.
 * Version is checked by `loadPersisted`; this only reads the field.
 */
export function readPersistedUndo(data: { undo?: unknown } | null | undefined): TurnCheckpoint[] {
  if (!data || !Array.isArray(data.undo)) return []
  const out: TurnCheckpoint[] = []
  for (const item of data.undo) {
    const checkpoint = readCheckpoint(item)
    if (checkpoint) out.push(checkpoint)
  }
  return out.slice(-UNDO_CAP)
}

function blobWithUndo(data: Persisted, undo: TurnCheckpoint[]): Persisted {
  if (undo.length === 0) {
    const { undo: _undo, ...rest } = data
    return rest
  }
  return { ...data, undo }
}

function undoSavePlan(undo: readonly TurnCheckpoint[] | undefined, activeSessionId: string): TurnCheckpoint[][] {
  const stack = [...(undo ?? [])].slice(-UNDO_CAP)
  const active = stack.filter((item) => item.sessionId === activeSessionId)
  const newestActive = active.at(-1)
  const plans: TurnCheckpoint[][] = []
  const seen = new Set<string>()
  const push = (next: readonly TurnCheckpoint[]) => {
    const mark = next.map((item) => String(stack.indexOf(item))).join(',')
    if (seen.has(mark)) return
    seen.add(mark)
    plans.push([...next])
  }
  for (const keep of RECENT_STEPS) {
    const tail = stack.slice(-keep)
    // A shorter tail can drop the turn the user can still undo. Try that turn first.
    if (newestActive && !tail.includes(newestActive)) push(active.slice(-keep))
    push(tail)
  }
  for (const keep of RECENT_STEPS) push(active.slice(-keep))
  push([])
  return plans
}

function checkpointForDisk(item: TurnCheckpoint): TurnCheckpoint {
  return {
    ...item,
    transcript: diskTranscript(item.transcript),
    messages: item.messages.map(messageForDisk),
    usage: snapshotUsage(item.usage),
  }
}

function messageForDisk(message: UiMessage): UiMessage {
  if (!message.tools?.some((tool) => tool.edits)) return message
  return {
    ...message,
    tools: message.tools.map(({ edits: _edits, ...tool }) => tool),
  }
}

function readCheckpoint(value: unknown): TurnCheckpoint | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Partial<TurnCheckpoint>
  if (typeof row.sessionId !== 'string' || !row.sessionId) return null
  if (typeof row.workspaceEpoch !== 'number' || !Number.isFinite(row.workspaceEpoch)) return null
  if (!Array.isArray(row.messages) || !Array.isArray(row.transcript) || !Array.isArray(row.edits)) return null
  const edits: EditRecord[] = []
  for (const edit of row.edits) {
    const read = readEdit(edit)
    if (read) edits.push(read)
  }
  const checkpoint: TurnCheckpoint = {
    sessionId: row.sessionId,
    workspaceEpoch: row.workspaceEpoch,
    messages: row.messages as UiMessage[],
    transcript: row.transcript,
    prompt: typeof row.prompt === 'string' ? row.prompt : '',
    hadImages: row.hadImages === true,
    shell: row.shell === true,
    edits,
    usage: snapshotUsage(row.usage),
  }
  if (typeof row.workspaceKey === 'string' && row.workspaceKey) checkpoint.workspaceKey = row.workspaceKey
  return checkpoint
}

function readEdit(value: unknown): EditRecord | null {
  if (!value || typeof value !== 'object') return null
  const edit = value as Partial<EditRecord>
  if (typeof edit.path !== 'string' || typeof edit.before !== 'string' || typeof edit.after !== 'string') return null
  const record: EditRecord = { path: edit.path, before: edit.before, after: edit.after }
  if (edit.created === true) record.created = true
  if (edit.deleted === true) record.deleted = true
  if (typeof edit.movedFrom === 'string') record.movedFrom = edit.movedFrom
  return record
}
