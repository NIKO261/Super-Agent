import { describe, expect, it } from 'vitest'
import { ioFor } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { parseAx } from './parse'
import { AX_HELP } from './help'
import { runAx } from './run'
import { splitLines } from './text'
import { undoEdits } from './undo'

describe('ax line endings', () => {
  it('cat shows CRLF files without stray carriage returns', async () => {
    const workspace = new MemoryWorkspace({ 'a.txt': 'one\r\ntwo\r\n' })
    const result = await runAx('cat a.txt', ioFor(workspace))
    expect(result.output).toBe('@ a.txt 1:2/2\n1|one\n2|two')
    expect(splitLines('x\r\ny')).toEqual(['x', 'y'])
  })

  it('rp matches LF text against a CRLF file and keeps the file CRLF', async () => {
    const workspace = new MemoryWorkspace({ 'a.txt': 'one\r\ntwo\r\nthree\r\n' })
    const result = await runAx(['rp a.txt', 'one', 'two', '~', 'uno', 'dos', 'dos-bis', '.'].join('\n'), ioFor(workspace))
    expect(result.ok).toBe(true)
    expect(await workspace.read('a.txt')).toBe('uno\r\ndos\r\ndos-bis\r\nthree\r\n')
  })

  it('rp still reports ambiguity and misses on CRLF files', async () => {
    const workspace = new MemoryWorkspace({ 'a.txt': 'x\r\nx\r\n' })
    const many = await runAx(['rp a.txt', 'x', '~', 'y', '.'].join('\n'), ioFor(workspace))
    expect(many.output).toBe('! rp matched >1 (2) 1, 2')
    expect(await workspace.read('a.txt')).toBe('x\r\nx\r\n')
    const none = await runAx(['rp a.txt', 'nope', '~', 'y', '.'].join('\n'), ioFor(workspace))
    expect(none.output).toBe('! rp no match')
  })

  it('write keeps the line endings of the file it overwrites', async () => {
    const workspace = new MemoryWorkspace({ 'a.txt': 'old\r\n' })
    await runAx(['write a.txt', 'new', 'lines', '.'].join('\n'), ioFor(workspace))
    expect(await workspace.read('a.txt')).toBe('new\r\nlines\r\n')
    await runAx(['write b.txt', 'fresh', '.'].join('\n'), ioFor(workspace))
    expect(await workspace.read('b.txt')).toBe('fresh\n')
  })
})

describe('ax cp', () => {
  it('parses and copies, recording a created file', async () => {
    expect(parseAx('cp a b')).toEqual([{ op: 'cp', from: 'a', to: 'b' }])
    expect(AX_HELP.length).toBeLessThan(320)
    const workspace = new MemoryWorkspace({ 'a.txt': 'hello\n' })
    const result = await runAx('cp a.txt copy/b.txt', ioFor(workspace))
    expect(result.output).toBe('ok copy/b.txt')
    expect(await workspace.read('copy/b.txt')).toBe('hello\n')
    expect(result.edits).toEqual([{ path: 'copy/b.txt', before: '', after: 'hello\n', created: true }])
  })

  it('fails when the source is missing', async () => {
    const result = await runAx('cp nope.txt b.txt', ioFor(new MemoryWorkspace({})))
    expect(result.ok).toBe(false)
  })
})

describe('ax undo records', () => {
  it('marks created files and undo removes them', async () => {
    const workspace = new MemoryWorkspace({ 'keep.txt': 'keep\n' })
    const io = ioFor(workspace)
    const run = await runAx(['write new.txt', 'hi', '.', 'write keep.txt', 'changed', '.'].join('\n'), io)
    expect(run.edits.map((edit) => [edit.path, edit.created ?? false])).toEqual([['new.txt', true], ['keep.txt', false]])
    const failed = await undoEdits(run.edits, io)
    expect(failed).toEqual([])
    await expect(workspace.read('new.txt')).rejects.toThrow()
    expect(await workspace.read('keep.txt')).toBe('keep\n')
  })

  it('restores a deleted file and a deleted folder', async () => {
    const workspace = new MemoryWorkspace({ 'a.txt': 'A', 'dir/b.txt': 'B', 'dir/sub/c.txt': 'C' })
    const io = ioFor(workspace)
    const run = await runAx('rm a.txt\nrm dir', io)
    expect(run.edits.map((edit) => edit.path).sort()).toEqual(['a.txt', 'dir/b.txt', 'dir/sub/c.txt'])
    expect(run.edits.every((edit) => edit.deleted)).toBe(true)
    await expect(workspace.read('dir/b.txt')).rejects.toThrow()
    await undoEdits(run.edits, io)
    expect(await workspace.read('a.txt')).toBe('A')
    expect(await workspace.read('dir/b.txt')).toBe('B')
    expect(await workspace.read('dir/sub/c.txt')).toBe('C')
  })

  it('moves a file back', async () => {
    const workspace = new MemoryWorkspace({ 'a.txt': 'A' })
    const io = ioFor(workspace)
    const run = await runAx('mv a.txt b.txt', io)
    expect(run.edits).toEqual([{ path: 'b.txt', before: '', after: '', movedFrom: 'a.txt' }])
    await undoEdits(run.edits, io)
    expect(await workspace.read('a.txt')).toBe('A')
    await expect(workspace.read('b.txt')).rejects.toThrow()
  })

  it('reports the paths it could not restore', async () => {
    const failed = await undoEdits([{ path: 'x', before: 'a', after: 'b' }], {
      write: async () => {
        throw new Error('disk full')
      },
      remove: async () => undefined,
      rename: async () => undefined,
    })
    expect(failed).toEqual(['x'])
  })

  it('refuses to delete or move the workspace root', async () => {
    const workspace = new MemoryWorkspace({ 'a.txt': 'A' })
    expect((await runAx('rm /', ioFor(workspace))).ok).toBe(false)
    expect((await runAx('mv / x', ioFor(workspace))).ok).toBe(false)
    expect(await workspace.read('a.txt')).toBe('A')
  })
})
