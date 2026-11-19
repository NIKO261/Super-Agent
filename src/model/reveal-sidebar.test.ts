import { afterEach, describe, expect, it, vi } from 'vitest'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { useIde } from './store'

afterEach(() => {
  vi.restoreAllMocks()
  replaceWithSample()
  useIde.setState({
    ready: false,
    tabs: [],
    activePath: null,
    buffers: {},
    entries: {},
    expanded: { '': true },
    sidebarOpen: true,
    palette: null,
    reveal: null,
    treeReveal: null,
    status: '',
  })
})

function nestedWorkspace() {
  const workspace = new MemoryWorkspace({
    'src/foo/bar.js': 'disk\n',
    'src/other.js': 'clean\n',
  })
  setWorkspace(workspace)
  return workspace
}

describe('reveal in the sidebar', () => {
  it('expands ancestors, refreshes them, opens a closed sidebar, and leaves a dirty buffer alone', async () => {
    const workspace = nestedWorkspace()
    const write = vi.spyOn(workspace, 'write')
    const listed: string[] = []
    const list = workspace.list.bind(workspace)
    vi.spyOn(workspace, 'list').mockImplementation(async (dir: string) => {
      listed.push(dir)
      return list(dir)
    })
    const editorReveal = { path: 'src/other.js', line: 1, column: 1, length: 4, token: 7 }
    useIde.setState({
      ready: true,
      tabs: ['src/foo/bar.js', 'src/other.js'],
      activePath: 'src/other.js',
      buffers: {
        'src/foo/bar.js': { content: 'dirty\n', saved: 'disk\n' },
        'src/other.js': { content: 'also dirty', saved: 'clean\n' },
      },
      entries: {},
      expanded: { '': true, tests: true },
      sidebarOpen: false,
      palette: 'files',
      reveal: editorReveal,
      treeReveal: null,
      status: '',
    })

    await useIde.getState().revealInSidebar('src/foo/bar.js')

    const state = useIde.getState()
    expect(listed).toEqual(['', 'src', 'src/foo'])
    expect(state.expanded).toEqual({ '': true, tests: true, src: true, 'src/foo': true })
    expect(state.entries['']?.map((entry) => entry.path)).toContain('src')
    expect(state.entries.src?.map((entry) => entry.path)).toContain('src/foo')
    expect(state.entries['src/foo']?.map((entry) => entry.path)).toContain('src/foo/bar.js')
    expect(state.sidebarOpen).toBe(true)
    expect(state.treeReveal).toEqual({ path: 'src/foo/bar.js', token: 1 })
    expect(state.reveal).toBe(editorReveal)
    expect(state.buffers['src/foo/bar.js']).toEqual({ content: 'dirty\n', saved: 'disk\n' })
    expect(state.buffers['src/other.js']).toEqual({ content: 'also dirty', saved: 'clean\n' })
    expect(state.tabs).toEqual(['src/foo/bar.js', 'src/other.js'])
    expect(state.activePath).toBe('src/other.js')
    expect(state.palette).toBe('files')
    expect(state.status).toBe('已在侧边栏中显示')
    expect(workspace.snapshot()).toEqual({ 'src/foo/bar.js': 'disk\n', 'src/other.js': 'clean\n' })
    expect(write).not.toHaveBeenCalled()

    await useIde.getState().revealInSidebar('src/foo/bar.js')
    expect(useIde.getState().treeReveal).toEqual({ path: 'src/foo/bar.js', token: 2 })
    expect(useIde.getState().buffers['src/foo/bar.js']?.content).toBe('dirty\n')
    expect(useIde.getState().tabs).toEqual(['src/foo/bar.js', 'src/other.js'])
  })

  it('uses the active file when no path is given', async () => {
    nestedWorkspace()
    useIde.setState({
      ready: true,
      tabs: ['src/foo/bar.js'],
      activePath: 'src/foo/bar.js',
      buffers: { 'src/foo/bar.js': { content: 'dirty\n', saved: 'disk\n' } },
      entries: {},
      expanded: { '': true },
      sidebarOpen: false,
      treeReveal: null,
      status: '',
    })
    await useIde.getState().revealInSidebar()
    expect(useIde.getState().treeReveal).toMatchObject({ path: 'src/foo/bar.js' })
    expect(useIde.getState().expanded.src).toBe(true)
    expect(useIde.getState().expanded['src/foo']).toBe(true)
    expect(useIde.getState().sidebarOpen).toBe(true)
    expect(useIde.getState().buffers['src/foo/bar.js']).toEqual({ content: 'dirty\n', saved: 'disk\n' })
    expect(useIde.getState().activePath).toBe('src/foo/bar.js')
  })

  it('expands and refreshes a directory target itself', async () => {
    const workspace = nestedWorkspace()
    const listed: string[] = []
    const list = workspace.list.bind(workspace)
    vi.spyOn(workspace, 'list').mockImplementation(async (dir: string) => {
      listed.push(dir)
      return list(dir)
    })
    useIde.setState({
      ready: true,
      tabs: ['src/foo/bar.js'],
      activePath: 'src/foo/bar.js',
      buffers: { 'src/foo/bar.js': { content: 'dirty\n', saved: 'disk\n' } },
      entries: {},
      expanded: { '': true },
      sidebarOpen: true,
      treeReveal: null,
      status: '',
    })
    await useIde.getState().revealInSidebar('src/foo')
    expect(listed).toEqual(['', 'src', 'src/foo'])
    expect(useIde.getState().expanded.src).toBe(true)
    expect(useIde.getState().expanded['src/foo']).toBe(true)
    expect(useIde.getState().entries['src/foo']?.map((entry) => entry.path)).toContain('src/foo/bar.js')
    expect(useIde.getState().treeReveal).toEqual({ path: 'src/foo', token: 1 })
    expect(useIde.getState().buffers['src/foo/bar.js']).toEqual({ content: 'dirty\n', saved: 'disk\n' })
    expect(useIde.getState().tabs).toEqual(['src/foo/bar.js'])
    expect(workspace.snapshot()['src/foo/bar.js']).toBe('disk\n')
  })

  it('only sets status when the path is missing, escapes, or there is no open file', async () => {
    const workspace = nestedWorkspace()
    const write = vi.spyOn(workspace, 'write')
    const list = vi.spyOn(workspace, 'list')
    useIde.setState({
      ready: true,
      tabs: ['src/foo/bar.js'],
      activePath: 'src/foo/bar.js',
      buffers: { 'src/foo/bar.js': { content: 'dirty\n', saved: 'disk\n' } },
      entries: { '': [] },
      expanded: { '': true, tests: true },
      sidebarOpen: false,
      reveal: null,
      treeReveal: null,
      status: '先前',
    })

    await useIde.getState().revealInSidebar('missing.js')
    expect(useIde.getState().status).toBe('找不到 missing.js')
    expect(unchanged()).toBe(true)

    await useIde.getState().revealInSidebar('../secret')
    expect(useIde.getState().status).toBe('路径超出了工作区')
    expect(unchanged()).toBe(true)

    await useIde.getState().revealInSidebar('')
    expect(useIde.getState().status).toBe('没有打开的文件')
    expect(unchanged()).toBe(true)

    useIde.setState({ activePath: null })
    await useIde.getState().revealInSidebar()
    expect(useIde.getState().status).toBe('没有打开的文件')
    expect(useIde.getState().activePath).toBeNull()
    expect(unchanged()).toBe(true)
    expect(list).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
    expect(workspace.snapshot()).toEqual({ 'src/foo/bar.js': 'disk\n', 'src/other.js': 'clean\n' })
  })

  it('does not move the tree when a file is opened', async () => {
    const workspace = nestedWorkspace()
    useIde.setState({
      ready: true,
      tabs: ['keep.js'],
      activePath: 'keep.js',
      buffers: {
        'keep.js': { content: 'dirty', saved: 'clean' },
      },
      entries: {},
      expanded: { '': true },
      sidebarOpen: false,
      reveal: null,
      treeReveal: null,
      status: '',
    })
    await useIde.getState().openPath('src/foo/bar.js', { reveal: { line: 1, column: 2, length: 4 } })
    const state = useIde.getState()
    expect(state.expanded).toEqual({ '': true })
    expect(state.sidebarOpen).toBe(false)
    expect(state.treeReveal).toBeNull()
    expect(state.reveal).toMatchObject({ path: 'src/foo/bar.js', line: 1, column: 2, length: 4 })
    expect(state.buffers['keep.js']).toEqual({ content: 'dirty', saved: 'clean' })
    expect(state.activePath).toBe('src/foo/bar.js')
    expect(workspace.snapshot()['src/foo/bar.js']).toBe('disk\n')
  })
})

function unchanged(): boolean {
  const state = useIde.getState()
  return state.sidebarOpen === false
    && state.treeReveal === null
    && state.reveal === null
    && state.tabs.length === 1
    && state.tabs[0] === 'src/foo/bar.js'
    && state.expanded.tests === true
    && state.expanded.src !== true
    && state.expanded['src/foo'] !== true
    && state.buffers['src/foo/bar.js']?.content === 'dirty\n'
    && state.buffers['src/foo/bar.js']?.saved === 'disk\n'
    && state.entries['']?.length === 0
}
