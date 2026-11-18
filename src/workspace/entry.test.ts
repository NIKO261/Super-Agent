import { describe, expect, it } from 'vitest'
import { childNames, entryName } from './entry'
import { MemoryWorkspace } from './memory'

describe('default entry names', () => {
  it('starts at untitled.js and folder, then skips names that are taken', () => {
    expect(entryName('file', [])).toBe('untitled.js')
    expect(entryName('file', ['untitled.js'])).toBe('untitled-2.js')
    expect(entryName('file', ['untitled.js', 'untitled-2.js'])).toBe('untitled-3.js')
    expect(entryName('file', ['untitled-2.js'])).toBe('untitled.js')
    expect(entryName('dir', [])).toBe('folder')
    expect(entryName('dir', ['folder'])).toBe('folder-2')
    expect(entryName('dir', ['folder', 'folder-2'])).toBe('folder-3')
  })

  it('reads only the names directly inside a directory', () => {
    expect(childNames('', ['untitled.js', 'src/untitled.js'])).toEqual(['untitled.js'])
    expect(childNames('src', ['untitled.js', 'src/untitled.js', 'src/nested/a.js'])).toEqual(['untitled.js'])
  })
})

describe('memory workspace create and rename', () => {
  it('still overwrites when a save writes an existing file', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'old' })
    await workspace.write('a.js', 'new')
    expect(await workspace.read('a.js')).toBe('new')
    await expect(workspace.createFile('a.js', '')).rejects.toThrow('exists')
    expect(await workspace.read('a.js')).toBe('new')
    await workspace.createFile('fresh.js', '')
    expect(await workspace.read('fresh.js')).toBe('')
    expect(await workspace.exists('a.js')).toBe(true)
    expect(await workspace.exists('missing.js')).toBe(false)
  })

  it('does not replace an existing file or folder on mkdir or rename', async () => {
    const workspace = new MemoryWorkspace({ 'untitled.js': 'keep', 'notes/a.txt': 'inside', 'a.js': 'A', 'b.js': 'B' })
    await expect(workspace.mkdir('untitled.js')).rejects.toThrow('exists')
    await expect(workspace.mkdir('notes')).rejects.toThrow('exists')
    await expect(workspace.rename('a.js', 'b.js')).rejects.toThrow('exists')
    expect(await workspace.read('untitled.js')).toBe('keep')
    expect(await workspace.read('notes/a.txt')).toBe('inside')
    expect(await workspace.read('a.js')).toBe('A')
    expect(await workspace.read('b.js')).toBe('B')
    await workspace.rename('a.js', 'c.js')
    expect(await workspace.read('c.js')).toBe('A')
    await expect(workspace.read('a.js')).rejects.toThrow()
    await workspace.mkdir('fresh')
    expect(await workspace.exists('fresh')).toBe(true)
  })

  it('renames a different case and still refuses when both names exist', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'A', 'src/a.js': 'child' })
    await workspace.rename('a.js', 'A.js')
    expect(await workspace.read('A.js')).toBe('A')
    await expect(workspace.read('a.js')).rejects.toThrow()
    expect((await workspace.list('')).map((entry) => entry.name)).toContain('A.js')
    await workspace.rename('src', 'Src')
    expect(await workspace.read('Src/a.js')).toBe('child')
    await expect(workspace.read('src/a.js')).rejects.toThrow()

    await workspace.write('a.js', 'lower')
    await expect(workspace.rename('a.js', 'A.js')).rejects.toThrow('exists')
    expect(await workspace.read('A.js')).toBe('A')
    expect(await workspace.read('a.js')).toBe('lower')
  })
})
