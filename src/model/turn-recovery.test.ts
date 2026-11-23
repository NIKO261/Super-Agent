import { describe, expect, it } from 'vitest'
import { emptyUsage } from '../agent/usage'
import type { EditRecord } from '../ax/run'
import {
  alignRestoredCheckpoints,
  describeRecovery,
  editsNotBlocked,
  fileRestoreAllowed,
  latestForSession,
  meterDropped,
  pathsBlockedByLaterTurns,
  planFileRecovery,
  restoredSessionUsage,
  sameCheckpointProject,
  scriptUsesShell,
  snapshotUsage,
  workspaceStorageKey,
  type TurnCheckpoint,
} from './turn-recovery'

const write = (path: string, before: string, after: string, extra: Partial<EditRecord> = {}): EditRecord => ({ path, before, after, ...extra })

function checkpoint(sessionId: string, edits: EditRecord[]): TurnCheckpoint {
  return {
    sessionId,
    workspaceEpoch: 0,
    messages: [],
    transcript: [],
    prompt: 'go',
    hadImages: false,
    shell: false,
    edits,
    usage: { ...emptyUsage },
  }
}

describe('plan file recovery', () => {
  it('puts a clean buffer and the disk copy back to the pre-turn bytes', () => {
    const buffers = { 'a.js': { content: 'v1', saved: 'v1' } }
    const plan = planFileRecovery([write('a.js', 'v0', 'v1')], buffers, { 'a.js': 'v1' })
    expect(plan.actions).toEqual([
      { type: 'write', path: 'a.js', content: 'v0', editor: 'replace', expectContent: 'v1', expectDisk: 'v1' },
    ])
    expect(plan.kept).toEqual([])
    expect(buffers['a.js']).toEqual({ content: 'v1', saved: 'v1' })
  })

  it('keeps unsaved editor text and still restores the disk bytes', () => {
    const plan = planFileRecovery([write('a.js', 'v0', 'v1')], { 'a.js': { content: 'typed', saved: 'v1' } }, { 'a.js': 'v1' })
    expect(plan.actions).toEqual([
      { type: 'write', path: 'a.js', content: 'v0', editor: 'keep', expectContent: 'typed', expectDisk: 'v1' },
    ])
    expect(plan.kept).toEqual(['a.js'])
  })

  it('does not overwrite disk bytes that are neither the agent result nor the checkpoint', () => {
    const plan = planFileRecovery([write('a.js', 'v0', 'v1')], { 'a.js': { content: 'mine', saved: 'mine' } }, { 'a.js': 'mine' })
    expect(plan.actions).toEqual([{ type: 'leave', path: 'a.js', reason: 'unsaved' }])
    expect(plan.kept).toEqual(['a.js'])
  })

  it('leaves a closed file alone when the disk copy diverged', () => {
    const plan = planFileRecovery([write('a.js', 'v0', 'v1')], {}, { 'a.js': 'other' })
    expect(plan.actions).toEqual([{ type: 'leave', path: 'a.js', reason: 'diverged' }])
  })

  it('does not recreate a file that disappeared after a normal edit', () => {
    const plan = planFileRecovery([write('a.js', 'v0', 'v1')], {}, { 'a.js': 'missing' })
    expect(plan.actions).toEqual([{ type: 'leave', path: 'a.js', reason: 'diverged' }])
  })

  it('rewrites a file the agent deleted', () => {
    const plan = planFileRecovery([write('a.js', 'v0', '', { deleted: true })], {}, { 'a.js': 'missing' })
    expect(plan.actions).toEqual([
      { type: 'write', path: 'a.js', content: 'v0', editor: 'absent', expectContent: null, expectDisk: 'missing' },
    ])
  })

  it('removes a created file and drops a buffer that still shows it', () => {
    const plan = planFileRecovery([write('c.js', '', 'new', { created: true })], { 'c.js': { content: 'new', saved: 'new' } }, { 'c.js': 'new' })
    expect(plan.actions).toEqual([
      { type: 'remove', path: 'c.js', editor: 'drop', expectContent: 'new', expectDisk: 'new' },
    ])
  })

  it('removes a created file and keeps a dirty buffer', () => {
    const plan = planFileRecovery(
      [write('c.js', '', 'new', { created: true })],
      { 'c.js': { content: 'typed', saved: 'new' } },
      { 'c.js': 'new' },
    )
    expect(plan.actions).toEqual([
      { type: 'remove', path: 'c.js', editor: 'keep', expectContent: 'typed', expectDisk: 'new' },
    ])
    expect(plan.kept).toEqual(['c.js'])
  })

  it('does not remove a created file the user saved over', () => {
    const plan = planFileRecovery(
      [write('c.js', '', 'new', { created: true })],
      { 'c.js': { content: 'mine', saved: 'mine' } },
      { 'c.js': 'mine' },
    )
    expect(plan.actions).toEqual([{ type: 'leave', path: 'c.js', reason: 'unsaved' }])
  })

  it('undoes a later edit before removing the file created in the same turn', () => {
    const plan = planFileRecovery(
      [write('a.js', '', 'one\n', { created: true }), write('a.js', 'one\n', 'two\n')],
      { 'a.js': { content: 'two\n', saved: 'two\n' } },
      { 'a.js': 'two\n' },
    )
    expect(plan.actions.map((action) => action.type)).toEqual(['write', 'remove'])
    expect(plan.actions[0]).toMatchObject({ type: 'write', content: 'one\n' })
    expect(plan.actions[1]).toMatchObject({ type: 'remove', editor: 'drop' })
  })

  it('moves a renamed file back and refuses when the old path has unsaved text', () => {
    const clean = planFileRecovery(
      [write('b.js', '', '', { movedFrom: 'a.js' })],
      { 'b.js': { content: 'body', saved: 'body' } },
      { 'b.js': 'body', 'a.js': 'missing' },
    )
    expect(clean.actions).toEqual([{ type: 'rename', from: 'b.js', to: 'a.js' }])
    const dirty = planFileRecovery(
      [write('b.js', '', '', { movedFrom: 'a.js' })],
      { 'b.js': { content: 'body', saved: 'body' }, 'a.js': { content: 'typed', saved: 'old' } },
      { 'b.js': 'body', 'a.js': 'missing' },
    )
    expect(dirty.actions).toEqual([{ type: 'leave', path: 'a.js', reason: 'unsaved' }])
    expect(dirty.kept).toEqual(['a.js'])
  })

  it('reports a file that cannot be read', () => {
    const plan = planFileRecovery([write('a.js', 'v0', 'v1')], {}, { 'a.js': 'unreadable' })
    expect(plan.actions).toEqual([{ type: 'leave', path: 'a.js', reason: 'unreadable' }])
  })
})

describe('later turns and shell commands', () => {
  it('blocks paths a later turn already changed', () => {
    const older = checkpoint('a', [write('a.js', 'v0', 'v1'), write('b.js', 'b0', 'b1')])
    const newer = checkpoint('b', [write('a.js', 'v1', 'v2', { movedFrom: 'a.js' })])
    const blocked = pathsBlockedByLaterTurns([newer])
    const split = editsNotBlocked(older.edits, blocked)
    expect(split.left).toEqual(['a.js'])
    expect(split.keep.map((edit) => edit.path)).toEqual(['b.js'])
    expect(latestForSession([older, newer], 'a')?.index).toBe(0)
    expect(latestForSession([older, newer], 'b')?.checkpoint.sessionId).toBe('b')
    expect(latestForSession([older], 'missing')).toBeNull()
  })

  it('recognizes a ps command and ignores ordinary ax', () => {
    expect(scriptUsesShell('ps npm test')).toBe(true)
    expect(scriptUsesShell('cat a.js\nps npm test')).toBe(true)
    expect(scriptUsesShell('rg ps')).toBe(false)
    expect(scriptUsesShell('write ps.txt\nps\n.')).toBe(false)
  })
})

describe('recovery status', () => {
  const base = { restoredFiles: false, kept: [], left: [], unread: [], failed: [], shell: false, projectChanged: false, hadImages: false, usageRewound: false }

  it('describes a conversation-only recovery', () => {
    expect(describeRecovery(base)).toBe('已回到发送前。这一轮的对话已经拿掉。')
  })

  it('describes restored files, kept editor text, and a project switch', () => {
    expect(describeRecovery({ ...base, restoredFiles: true })).toBe('已回到发送前。对话和这一轮改过的文件都恢复了。')
    expect(describeRecovery({ ...base, restoredFiles: true, kept: ['a.js'] })).toBe('已回到发送前。磁盘上的修改恢复了。a.js 里没保存的内容还在。')
    expect(describeRecovery({ ...base, projectChanged: true, shell: true, hadImages: true })).toBe(
      '已回到发送前。对话已经拿掉。项目已经换过，文件没有动。终端命令改过的地方没有撤回。附图没有放回。',
    )
    expect(describeRecovery({ ...base, left: ['a.js'], unread: ['b.js'], failed: [] })).toBe(
      '已回到发送前。对话已经拿掉。a.js 后来改过，没有覆盖。b.js 没能读到，没有覆盖。',
    )
    expect(describeRecovery({ ...base, failed: ['a.js'] })).toBe('已回到发送前。对话已经拿掉，但 a.js 没能恢复。')
    expect(describeRecovery({ ...base, usageRewound: true })).toBe('已回到发送前。这一轮的对话已经拿掉。这一轮的估计 token 已从用量里拿掉。')
  })
})

describe('usage snapshot', () => {
  it('copies the meter from before the turn and does not share the object', () => {
    const live = { ...emptyUsage, promptTokens: 12, completionTokens: 3, cachedTokens: 1, cachePromptTokens: 4, tokensPerSecond: 8, lastPromptTokens: 12 }
    const shot = snapshotUsage(live)
    live.promptTokens = 99
    expect(shot).toEqual({ ...emptyUsage, promptTokens: 12, completionTokens: 3, cachedTokens: 1, cachePromptTokens: 4, tokensPerSecond: 8, lastPromptTokens: 12 })
    expect(shot).not.toBe(live)
    expect(restoredSessionUsage(shot)).toEqual(shot)
    expect(restoredSessionUsage(shot)).not.toBe(shot)
  })

  it('restores an empty meter when the session had no usage', () => {
    expect(snapshotUsage(undefined)).toEqual(emptyUsage)
    expect(restoredSessionUsage(undefined)).toEqual(emptyUsage)
    expect(restoredSessionUsage(null)).toEqual(emptyUsage)
    expect(snapshotUsage({ promptTokens: Number.NaN, completionTokens: -4, cachedTokens: 2, cachePromptTokens: 0, tokensPerSecond: 0, lastPromptTokens: 1 })).toEqual({
      ...emptyUsage,
      cachedTokens: 2,
      lastPromptTokens: 1,
    })
  })

  it('reports a rewind only when the restored meter is lower', () => {
    const before = { ...emptyUsage, promptTokens: 40, completionTokens: 10 }
    const restored = snapshotUsage({ ...emptyUsage, promptTokens: 12, completionTokens: 3 })
    expect(meterDropped(before, restored)).toBe(true)
    expect(meterDropped(restored, restored)).toBe(false)
    expect(meterDropped(undefined, snapshotUsage(undefined))).toBe(false)
  })
})

describe('workspace key and epoch', () => {
  it('treats a Windows path and its slash form as the same folder', () => {
    expect(workspaceStorageKey('C:\\Work\\App\\')).toBe('folder:c:/work/app')
    expect(workspaceStorageKey('c:/Work/App')).toBe(workspaceStorageKey('C:\\Work\\App\\'))
    expect(workspaceStorageKey(null)).toBe('memory')
    expect(workspaceStorageKey('   ')).toBe('memory')
  })

  it('remaps a matching workspace onto the new epoch and leaves a different folder alone', () => {
    const same = checkpoint('s', [write('a.js', 'v0', 'v1')])
    same.workspaceEpoch = 9
    same.workspaceKey = workspaceStorageKey('C:\\Work\\App')
    const openKey = workspaceStorageKey('c:/work/app')
    const aligned = alignRestoredCheckpoints([same], 'folder:c:/work/app', openKey, 1)
    const alignedTurn = aligned[0]
    expect(alignedTurn?.workspaceEpoch).toBe(1)
    expect(alignedTurn?.workspaceKey).toBe(openKey)
    expect(alignedTurn && fileRestoreAllowed(alignedTurn, { epoch: 1, key: openKey })).toBe(true)
    expect(same.workspaceEpoch).toBe(9)

    const other = alignRestoredCheckpoints([same], 'folder:c:/work/app', workspaceStorageKey('D:\\Else'), 1)
    const otherTurn = other[0]
    expect(otherTurn?.workspaceEpoch).toBe(9)
    expect(otherTurn && fileRestoreAllowed(otherTurn, { epoch: 1, key: workspaceStorageKey('D:\\Else') })).toBe(false)
    expect(fileRestoreAllowed({ workspaceEpoch: 9, workspaceKey: openKey }, { epoch: 1, key: openKey })).toBe(true)
    expect(fileRestoreAllowed({ workspaceEpoch: 1 }, { epoch: 1, key: 'memory' })).toBe(true)
    expect(fileRestoreAllowed({ workspaceEpoch: 9 }, { epoch: 1, key: 'memory' })).toBe(false)
  })

  it('keeps later turns in the same project blocking paths, even when only the key matches', () => {
    const older = checkpoint('a', [write('a.js', 'v0', 'v1')])
    const newer = checkpoint('b', [write('a.js', 'v1', 'v2')])
    older.workspaceKey = 'memory'
    newer.workspaceKey = 'memory'
    newer.workspaceEpoch = 3
    expect(sameCheckpointProject(older, newer)).toBe(true)
    newer.workspaceKey = workspaceStorageKey('D:\\Else')
    expect(sameCheckpointProject(older, newer)).toBe(false)
    const unkeyed = checkpoint('c', [])
    unkeyed.workspaceEpoch = older.workspaceEpoch
    expect(sameCheckpointProject(older, unkeyed)).toBe(true)
  })
})
