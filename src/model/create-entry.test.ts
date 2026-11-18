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

  it('renames a.js to A.js when that name is free and keeps the dirty buffer', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'saved' })
    setWorkspace(workspace)
    useIde.setState({
      composer: { kind: 'rename', dir: '', from: 'a.js', value: 'A.js' },
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'dirty', saved: 'saved' } },
      status: '',
    })
    await useIde.getState().commitComposer()
    expect(useIde.getState().composer).toBeNull()
    expect(useIde.getState().status).toBe('')
    expect(useIde.getState().tabs).toEqual(['A.js'])
    expect(useIde.getState().activePath).toBe('A.js')
    expect(useIde.getState().buffers['A.js']).toEqual({ content: 'dirty', saved: 'saved' })
    expect(useIde.getState().buffers['a.js']).toBeUndefined()
    expect(await workspace.read('A.js')).toBe('saved')
    await expect(workspace.read('a.js')).rejects.toThrow()
    expect((await workspace.list('')).map((entry) => entry.name)).toEqual(['A.js'])
    expect(useIde.getState().entries['']?.map((entry) => entry.name)).toEqual(['A.js'])
  })

  it('does not rename a.js onto a distinct A.js', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'A', 'A.js': 'OTHER' })
    setWorkspace(workspace)
    useIde.setState({
      composer: { kind: 'rename', dir: '', from: 'a.js', value: 'A.js' },
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'dirty', saved: 'A' } },
      status: '',
    })
    await useIde.getState().commitComposer()
    expect(await workspace.read('a.js')).toBe('A')
    expect(await workspace.read('A.js')).toBe('OTHER')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'dirty', saved: 'A' })
    expect(useIde.getState().buffers['A.js']).toBeUndefined()
    expect(useIde.getState().tabs).toEqual(['a.js'])
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().composer).toMatchObject({ kind: 'rename', from: 'a.js', value: 'A.js' })
    expect(useIde.getState().status).toBe('这个名字已经在了，没有覆盖')
  })

  it('does not rename onto an open buffer that differs only by case', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'A' })
    setWorkspace(workspace)
    const rename = vi.spyOn(workspace, 'rename')
    useIde.setState({
      composer: { kind: 'rename', dir: '', from: 'a.js', value: 'A.js' },
      tabs: ['a.js', 'A.js'],
      activePath: 'a.js',
      buffers: {
        'a.js': { content: 'dirty', saved: 'A' },
        'A.js': { content: 'other dirty', saved: 'other' },
      },
      status: '',
    })
    await useIde.getState().commitComposer()
    expect(rename).not.toHaveBeenCalled()
    expect(await workspace.read('a.js')).toBe('A')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'dirty', saved: 'A' })
    expect(useIde.getState().buffers['A.js']).toEqual({ content: 'other dirty', saved: 'other' })
    expect(useIde.getState().tabs).toEqual(['a.js', 'A.js'])
    expect(useIde.getState().composer).toMatchObject({ from: 'a.js', value: 'A.js' })
    expect(useIde.getState().status).toBe('这个名字已经在了，没有覆盖')
  })

  it('renames a folder case and keeps child dirty buffers', async () => {
    const workspace = new MemoryWorkspace({ 'src/a.js': 'saved', 'keep.js': 'stay' })
    setWorkspace(workspace)
    useIde.setState({
      composer: { kind: 'rename', dir: '', from: 'src', value: 'Src' },
      tabs: ['src/a.js', 'keep.js'],
      activePath: 'src/a.js',
      buffers: {
        'src/a.js': { content: 'dirty', saved: 'saved' },
        'keep.js': { content: 'stay', saved: 'stay' },
      },
      expanded: { '': true, src: true },
      status: '',
    })
    await useIde.getState().commitComposer()
    expect(useIde.getState().composer).toBeNull()
    expect(useIde.getState().tabs).toEqual(['Src/a.js', 'keep.js'])
    expect(useIde.getState().activePath).toBe('Src/a.js')
    expect(useIde.getState().buffers['Src/a.js']).toEqual({ content: 'dirty', saved: 'saved' })
    expect(useIde.getState().buffers['src/a.js']).toBeUndefined()
    expect(useIde.getState().buffers['keep.js']).toEqual({ content: 'stay', saved: 'stay' })
    expect(useIde.getState().expanded.Src).toBe(true)
    expect(await workspace.read('Src/a.js')).toBe('saved')
    await expect(workspace.read('src/a.js')).rejects.toThrow()
    expect(await workspace.read('keep.js')).toBe('stay')
    const names = (await workspace.list('')).map((entry) => entry.name)
    expect(names).toContain('Src')
    expect(names).not.toContain('src')
    expect(useIde.getState().entries['']?.map((entry) => entry.name)).toEqual(expect.arrayContaining(['Src', 'keep.js']))
  })

  it('renames only the case when exists() already sees the source', async () => {
    const workspace = new MemoryWorkspace({ 'app.tsx': 'saved', 'src/a.js': 'nested' })
    const realExists = workspace.exists.bind(workspace)
    workspace.exists = async (path) => {
      const folded = path.toLowerCase()
      const files = Object.keys(workspace.snapshot())
      if (files.some((item) => item.toLowerCase() === folded || item.toLowerCase().startsWith(`${folded}/`))) return true
      return realExists(path)
    }
    setWorkspace(workspace)
    useIde.setState({
      composer: { kind: 'rename', dir: '', from: 'app.tsx', value: 'App.tsx' },
      tabs: ['app.tsx', 'src/a.js'],
      activePath: 'app.tsx',
      buffers: {
        'app.tsx': { content: 'dirty', saved: 'saved' },
        'src/a.js': { content: 'nested-dirty', saved: 'nested' },
      },
      status: '',
    })
    await useIde.getState().commitComposer()
    expect(useIde.getState().status).toBe('')
    expect(useIde.getState().composer).toBeNull()
    expect(useIde.getState().tabs).toEqual(['App.tsx', 'src/a.js'])
    expect(useIde.getState().activePath).toBe('App.tsx')
    expect(useIde.getState().buffers['App.tsx']).toEqual({ content: 'dirty', saved: 'saved' })
    expect(useIde.getState().buffers['app.tsx']).toBeUndefined()
    expect(await workspace.read('App.tsx')).toBe('saved')
    expect((await workspace.list('')).map((entry) => entry.name)).toContain('App.tsx')

    useIde.setState({ composer: { kind: 'rename', dir: '', from: 'src', value: 'Src' }, status: '' })
    await useIde.getState().commitComposer()
    expect(useIde.getState().status).toBe('')
    expect(useIde.getState().composer).toBeNull()
    expect(useIde.getState().tabs).toEqual(['App.tsx', 'Src/a.js'])
    expect(useIde.getState().activePath).toBe('App.tsx')
    expect(useIde.getState().buffers['Src/a.js']).toEqual({ content: 'nested-dirty', saved: 'nested' })
    expect(useIde.getState().buffers['src/a.js']).toBeUndefined()
    expect(await workspace.read('Src/a.js')).toBe('nested')
    const names = (await workspace.list('')).map((entry) => entry.name)
    expect(names).toContain('Src')
    expect(names).not.toContain('src')

    useIde.setState({ composer: { kind: 'file', dir: '', value: 'APP.tsx' }, status: '' })
    await useIde.getState().commitComposer()
    expect(await workspace.read('App.tsx')).toBe('saved')
    expect(useIde.getState().status).toBe('这个名字已经在了，没有覆盖')
    expect(useIde.getState().composer?.value).toBe('APP.tsx')
  })

  it('closes the composer when the rename name is unchanged', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'saved' })
    setWorkspace(workspace)
    const rename = vi.spyOn(workspace, 'rename')
    useIde.setState({
      composer: { kind: 'rename', dir: '', from: 'a.js', value: 'a.js' },
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'dirty', saved: 'saved' } },
      status: '',
    })
    await useIde.getState().commitComposer()
    expect(rename).not.toHaveBeenCalled()
    expect(useIde.getState().composer).toBeNull()
    expect(useIde.getState().status).toBe('')
    expect(useIde.getState().tabs).toEqual(['a.js'])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'dirty', saved: 'saved' })
    expect(await workspace.read('a.js')).toBe('saved')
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
