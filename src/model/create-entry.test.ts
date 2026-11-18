import { afterEach, describe, expect, it, vi } from 'vitest'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { useIde } from './store'

afterEach(() => {
  vi.restoreAllMocks()
  replaceWithSample()
  useIde.setState({
    ready: false,
    composer: null,
    tabs: [],
    activePath: null,
    buffers: {},
    status: '',
    entries: {},
    expanded: { '': true },
    running: false,
  })
})

describe('creating and renaming an entry', () => {
  it('does not overwrite an existing file, and leaves a dirty buffer alone', async () => {
    const workspace = new MemoryWorkspace({ 'untitled.js': 'saved' })
    setWorkspace(workspace)
    const write = vi.spyOn(workspace, 'write')
    useIde.setState({
      composer: { kind: 'file', dir: '', value: 'untitled.js' },
      tabs: ['untitled.js'],
      activePath: 'untitled.js',
      buffers: { 'untitled.js': { content: 'dirty', saved: 'saved' } },
      status: '',
    })
    await useIde.getState().commitComposer()
    expect(write).not.toHaveBeenCalled()
    expect(await workspace.read('untitled.js')).toBe('saved')
    expect(useIde.getState().buffers['untitled.js']).toEqual({ content: 'dirty', saved: 'saved' })
    expect(useIde.getState().tabs).toEqual(['untitled.js'])
    expect(useIde.getState().composer).toEqual({ kind: 'file', dir: '', value: 'untitled.js' })
    expect(useIde.getState().status).toBe('这个名字已经在了，没有覆盖')
  })

  it('does not replace an unsaved buffer when that path is no longer on disk', async () => {
    const workspace = new MemoryWorkspace({})
    setWorkspace(workspace)
    useIde.setState({
      composer: { kind: 'file', dir: '', value: 'ghost.js' },
      tabs: ['ghost.js'],
      activePath: 'ghost.js',
      buffers: { 'ghost.js': { content: 'keep me', saved: 'old' } },
    })
    await useIde.getState().commitComposer()
    await expect(workspace.read('ghost.js')).rejects.toThrow()
    expect(useIde.getState().buffers['ghost.js']).toEqual({ content: 'keep me', saved: 'old' })
    expect(useIde.getState().composer?.value).toBe('ghost.js')
    expect(useIde.getState().status).toBe('这个名字已经在了，没有覆盖')
  })

  it('does not replace an existing folder, or a file that already uses that name', async () => {
    const workspace = new MemoryWorkspace({ 'notes/a.txt': 'keep', readme: 'text' })
    setWorkspace(workspace)
    useIde.setState({ composer: { kind: 'dir', dir: '', value: 'notes' }, status: '' })
    await useIde.getState().commitComposer()
    expect(await workspace.read('notes/a.txt')).toBe('keep')
    expect(useIde.getState().composer?.value).toBe('notes')
    expect(useIde.getState().status).toBe('这个名字已经在了，没有覆盖')

    useIde.setState({ composer: { kind: 'dir', dir: '', value: 'readme' }, status: '' })
    await useIde.getState().commitComposer()
    expect(await workspace.read('readme')).toBe('text')
    expect(await workspace.exists('readme')).toBe(true)
    expect((await workspace.list('')).some((entry) => entry.name === 'readme' && entry.kind === 'file')).toBe(true)
    expect(useIde.getState().status).toBe('这个名字已经在了，没有覆盖')
  })

  it('picks a default name that is not already in the directory', async () => {
    const workspace = new MemoryWorkspace({ 'untitled.js': 'keep', 'src/untitled.js': 'nested', 'folder/a.txt': 'x' })
    setWorkspace(workspace)
    await useIde.getState().createEntry('file', '')
    expect(useIde.getState().composer).toEqual({ kind: 'file', dir: '', value: 'untitled-2.js' })
    await useIde.getState().createEntry('file', 'src')
    expect(useIde.getState().composer).toEqual({ kind: 'file', dir: 'src', value: 'untitled-2.js' })
    await useIde.getState().createEntry('dir', '')
    expect(useIde.getState().composer).toEqual({ kind: 'dir', dir: '', value: 'folder-2' })
  })

  it('skips a default the workspace treats as the same path', async () => {
    const workspace = new MemoryWorkspace({ 'UNTITLED.JS': 'keep' })
    workspace.exists = async (path) => Object.keys(workspace.snapshot()).some((item) => item.toLowerCase() === path.toLowerCase())
      || (await MemoryWorkspace.prototype.exists.call(workspace, path))
    setWorkspace(workspace)
    await useIde.getState().createEntry('file', '')
    expect(useIde.getState().composer).toEqual({ kind: 'file', dir: '', value: 'untitled-2.js' })
    expect(await workspace.read('UNTITLED.JS')).toBe('keep')
  })

  it('does not truncate a file that appears after the existence check', async () => {
    const workspace = new MemoryWorkspace({ 'untitled.js': 'keep' })
    workspace.exists = async () => false
    const write = vi.spyOn(workspace, 'write')
    setWorkspace(workspace)
    useIde.setState({
      composer: { kind: 'file', dir: '', value: 'untitled.js' },
      tabs: [],
      buffers: {},
      activePath: null,
      status: '',
    })
    await useIde.getState().commitComposer()
    expect(write).not.toHaveBeenCalled()
    expect(await workspace.read('untitled.js')).toBe('keep')
    expect(useIde.getState().buffers['untitled.js']).toBeUndefined()
    expect(useIde.getState().composer?.value).toBe('untitled.js')
    expect(useIde.getState().status).toBe('这个名字已经在了，没有覆盖')
  })

  it('skips untitled.js when that name is only an open buffer', async () => {
    setWorkspace(new MemoryWorkspace({}))
    useIde.setState({
      tabs: ['untitled.js'],
      buffers: { 'untitled.js': { content: 'dirty', saved: '' } },
    })
    await useIde.getState().createEntry('file', '')
    expect(useIde.getState().composer?.value).toBe('untitled-2.js')
  })

  it('creates a free file and a free folder', async () => {
    const workspace = new MemoryWorkspace({ 'keep.js': 'keep' })
    setWorkspace(workspace)
    useIde.setState({ composer: { kind: 'file', dir: '', value: 'fresh.js' }, tabs: [], buffers: {}, activePath: null })
    await useIde.getState().commitComposer()
    expect(await workspace.read('fresh.js')).toBe('')
    expect(await workspace.read('keep.js')).toBe('keep')
    expect(useIde.getState().composer).toBeNull()
    expect(useIde.getState().activePath).toBe('fresh.js')
    expect(useIde.getState().buffers['fresh.js']).toEqual({ content: '', saved: '' })

    useIde.setState({ composer: { kind: 'dir', dir: '', value: 'notes' } })
    await useIde.getState().commitComposer()
    expect(await workspace.exists('notes')).toBe(true)
    expect(useIde.getState().expanded.notes).toBe(true)
    expect(useIde.getState().composer).toBeNull()
    expect(await workspace.read('keep.js')).toBe('keep')
  })

  it('does not rename onto an existing path', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'A', 'b.js': 'B', 'src/a.js': 'SA', 'src/b.js': 'SB' })
    setWorkspace(workspace)
    const rename = vi.spyOn(workspace, 'rename')
    useIde.setState({
      composer: { kind: 'rename', dir: '', from: 'a.js', value: 'b.js' },
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'dirty', saved: 'A' } },
      status: '',
    })
    await useIde.getState().commitComposer()
    expect(rename).not.toHaveBeenCalled()
    expect(await workspace.read('a.js')).toBe('A')
    expect(await workspace.read('b.js')).toBe('B')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'dirty', saved: 'A' })
    expect(useIde.getState().buffers['b.js']).toBeUndefined()
    expect(useIde.getState().tabs).toEqual(['a.js'])
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().composer).toMatchObject({ kind: 'rename', from: 'a.js', value: 'b.js' })
    expect(useIde.getState().status).toBe('这个名字已经在了，没有覆盖')

    useIde.setState({
      composer: { kind: 'rename', dir: 'src', from: 'src/a.js', value: 'b.js' },
      status: '',
    })
    await useIde.getState().commitComposer()
    expect(await workspace.read('src/a.js')).toBe('SA')
    expect(await workspace.read('src/b.js')).toBe('SB')
    expect(useIde.getState().status).toBe('这个名字已经在了，没有覆盖')
  })

  it('renames a dirty buffer onto a free name and keeps the edits', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'saved', 'src/a.js': 'nested' })
    setWorkspace(workspace)
    useIde.setState({
      composer: { kind: 'rename', dir: '', from: 'a.js', value: 'b.js' },
      tabs: ['a.js', 'src/a.js'],
      activePath: 'a.js',
      buffers: {
        'a.js': { content: 'dirty', saved: 'saved' },
        'src/a.js': { content: 'nested-dirty', saved: 'nested' },
      },
    })
    await useIde.getState().commitComposer()
    expect(useIde.getState().composer).toBeNull()
    expect(useIde.getState().tabs).toEqual(['b.js', 'src/a.js'])
    expect(useIde.getState().activePath).toBe('b.js')
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'dirty', saved: 'saved' })
    expect(useIde.getState().buffers['a.js']).toBeUndefined()
    expect(useIde.getState().buffers['src/a.js']).toEqual({ content: 'nested-dirty', saved: 'nested' })
    expect(await workspace.read('b.js')).toBe('saved')
    await expect(workspace.read('a.js')).rejects.toThrow()
    expect(await workspace.read('src/a.js')).toBe('nested')
  })

  it('follows the new-file path without wiping a taken untitled.js', async () => {
    const workspace = new MemoryWorkspace({ 'untitled.js': 'keep' })
    setWorkspace(workspace)
    useIde.setState({
      tabs: ['untitled.js'],
      activePath: 'untitled.js',
      buffers: { 'untitled.js': { content: 'dirty', saved: 'keep' } },
    })
    await useIde.getState().createEntry('file', '')
    expect(useIde.getState().composer).toEqual({ kind: 'file', dir: '', value: 'untitled-2.js' })
    await useIde.getState().commitComposer()
    expect(await workspace.read('untitled.js')).toBe('keep')
    expect(await workspace.read('untitled-2.js')).toBe('')
    expect(useIde.getState().buffers['untitled.js']).toEqual({ content: 'dirty', saved: 'keep' })
    expect(useIde.getState().buffers['untitled-2.js']).toEqual({ content: '', saved: '' })
    expect(useIde.getState().composer).toBeNull()

    useIde.setState({ composer: { kind: 'file', dir: '', value: 'notes' } })
    await workspace.mkdir('notes')
    await useIde.getState().commitComposer()
    expect(await workspace.exists('notes')).toBe(true)
    expect((await workspace.list('')).find((entry) => entry.name === 'notes')?.kind).toBe('dir')
    expect(useIde.getState().status).toBe('这个名字已经在了，没有覆盖')
    expect(useIde.getState().composer?.value).toBe('notes')
  })

  it('still saves over the file that is already open', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'old', 'b.js': 'stay' })
    setWorkspace(workspace)
    useIde.setState({
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'new', saved: 'old' } },
      composer: null,
    })
    await useIde.getState().save()
    expect(await workspace.read('a.js')).toBe('new')
    expect(await workspace.read('b.js')).toBe('stay')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'new', saved: 'new' })
    expect(useIde.getState().status).toBe('已保存')
  })
})
