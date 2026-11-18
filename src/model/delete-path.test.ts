import { afterEach, describe, expect, it, vi } from 'vitest'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { flushPersistedState, useIde } from './store'

const timers = new Set<ReturnType<typeof setTimeout>>()

function installBrowser() {
  const jar = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => jar.get(key) ?? null,
    setItem: (key: string, value: string) => {
      jar.set(key, value)
    },
    removeItem: (key: string) => {
      jar.delete(key)
    },
    clear: () => jar.clear(),
  })
  vi.stubGlobal('window', {
    setTimeout: (handler: () => void, timeout?: number) => {
      const id = setTimeout(handler, timeout)
      timers.add(id)
      return id
    },
    clearTimeout: (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id)
      clearTimeout(id)
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })
}

function armDirty() {
  const workspace = new MemoryWorkspace({ 'a.js': 'a0', 'b.js': 'b0', 'c.js': 'c0' })
  setWorkspace(workspace)
  useIde.setState({
    running: false,
    ready: true,
    tabs: ['a.js', 'b.js', 'c.js'],
    activePath: 'a.js',
    buffers: {
      'a.js': { content: 'a1', saved: 'a0' },
      'b.js': { content: 'b1', saved: 'b0' },
      'c.js': { content: 'c0', saved: 'c0' },
    },
    leavePrompt: null,
    projectPrompt: null,
    status: '',
    expanded: { '': true },
  })
  return workspace
}

function armFolder() {
  const workspace = new MemoryWorkspace({
    'src/a.js': 'a0',
    'src/clean.js': 'c0',
    'src2/a.js': 's0',
    'other.js': 'o0',
  })
  setWorkspace(workspace)
  useIde.setState({
    running: false,
    ready: true,
    tabs: ['src/a.js', 'src/clean.js', 'src2/a.js', 'other.js'],
    activePath: 'src/a.js',
    buffers: {
      'src/a.js': { content: 'a1', saved: 'a0' },
      'src/clean.js': { content: 'c0', saved: 'c0' },
      'src2/a.js': { content: 's1', saved: 's0' },
      'other.js': { content: 'o1', saved: 'o0' },
    },
    leavePrompt: null,
    projectPrompt: null,
    status: '',
    expanded: { '': true, src: true },
  })
  return workspace
}

afterEach(() => {
  if (useIde.getState().leavePrompt) useIde.getState().answerLeave('cancel')
  if (useIde.getState().projectPrompt) useIde.getState().cancelProjectName()
  flushPersistedState()
  for (const id of timers) clearTimeout(id)
  timers.clear()
  vi.unstubAllGlobals()
  replaceWithSample()
  useIde.setState({
    ready: false,
    tabs: [],
    activePath: null,
    buffers: {},
    status: '',
    running: false,
    leavePrompt: null,
    projectPrompt: null,
    expanded: { '': true },
  })
})

describe('sidebar delete', () => {
  it('keeps a dirty file, its tab, and the unsaved text when the user stays', async () => {
    installBrowser()
    const workspace = armDirty()
    const pending = useIde.getState().deletePath('a.js')
    expect(useIde.getState().leavePrompt?.reason).toBe('delete')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js'])
    useIde.getState().answerLeave('cancel')
    await pending
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(await workspace.read('a.js')).toBe('a0')
    expect(await workspace.read('b.js')).toBe('b0')

    flushPersistedState()
    const stored = readStored()
    expect(stored.tabs).toEqual(['a.js', 'b.js', 'c.js'])
    expect(stored.drafts).toEqual({ 'a.js': 'a1', 'b.js': 'b1' })
    expect(stored.files?.['a.js']).toBe('a0')

    useIde.setState({ buffers: {}, tabs: [], activePath: null, ready: false })
    await useIde.getState().boot()
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(await workspace.read('a.js')).toBe('a0')
  })

  it('drops the file, the tab, and the draft when the user discards', async () => {
    installBrowser()
    const workspace = armDirty()
    const pending = useIde.getState().deletePath('a.js')
    useIde.getState().answerLeave('discard')
    await pending
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual(['b.js', 'c.js'])
    expect(useIde.getState().activePath).toBe('c.js')
    expect(useIde.getState().buffers['a.js']).toBeUndefined()
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(await workspace.exists('a.js')).toBe(false)
    expect(await workspace.read('b.js')).toBe('b0')
    expect(await workspace.read('c.js')).toBe('c0')

    flushPersistedState()
    const stored = readStored()
    expect(stored.tabs).toEqual(['b.js', 'c.js'])
    expect(stored.drafts).toEqual({ 'b.js': 'b1' })
    expect(stored.files?.['a.js']).toBeUndefined()
    expect(stored.files?.['b.js']).toBe('b0')

    useIde.setState({ buffers: {}, tabs: [], activePath: null, ready: false })
    await useIde.getState().boot()
    expect(useIde.getState().tabs).toEqual(['b.js', 'c.js'])
    expect(useIde.getState().buffers['a.js']).toBeUndefined()
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(useIde.getState().activePath).toBe('c.js')
  })

  it('treats save as stay and does not delete', async () => {
    const workspace = armDirty()
    const pending = useIde.getState().deletePath('a.js')
    useIde.getState().answerLeave('save')
    await pending
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(await workspace.read('a.js')).toBe('a0')
    expect(await workspace.read('b.js')).toBe('b0')
  })

  it('stays when the delete prompt fails', async () => {
    const workspace = armDirty()
    const original = useIde.getState().askToLeave
    useIde.setState({
      askToLeave: () => Promise.reject(new Error('closed')),
    })
    try {
      await useIde.getState().deletePath('a.js')
      expect(useIde.getState().leavePrompt).toBeNull()
      expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
      expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
      expect(await workspace.read('a.js')).toBe('a0')
    } finally {
      useIde.setState({ askToLeave: original })
    }
  })

  it('does not delete or discard while the delete sheet is open', async () => {
    const workspace = armDirty()
    const pending = useIde.getState().deletePath('a.js')
    expect(useIde.getState().leavePrompt?.reason).toBe('delete')
    const second = useIde.getState().deletePath('a.js')
    const clean = useIde.getState().deletePath('c.js')
    const closing = useIde.getState().closeTab('b.js')
    const switching = useIde.getState().newProject()
    const quit = useIde.getState().askToLeave(['a.js', 'b.js'], 'quit')
    await second
    await clean
    await closing
    await switching
    await expect(quit).resolves.toBe('cancel')
    expect(useIde.getState().leavePrompt?.reason).toBe('delete')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js'])
    expect(useIde.getState().projectPrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(await workspace.read('a.js')).toBe('a0')
    expect(await workspace.read('c.js')).toBe('c0')
    useIde.getState().answerLeave('cancel')
    await pending
    expect(await workspace.read('a.js')).toBe('a0')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
  })

  it('deletes a clean file without a leave sheet and leaves other dirty files alone', async () => {
    const workspace = armDirty()
    const pending = useIde.getState().deletePath('c.js')
    expect(useIde.getState().leavePrompt).toBeNull()
    await pending
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js'])
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().buffers['c.js']).toBeUndefined()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(await workspace.exists('c.js')).toBe(false)
    expect(await workspace.read('a.js')).toBe('a0')
    expect(await workspace.read('b.js')).toBe('b0')
  })

  it('keeps a dirty folder and the files outside it when the user stays', async () => {
    const workspace = armFolder()
    const pending = useIde.getState().deletePath('src')
    expect(useIde.getState().leavePrompt?.reason).toBe('delete')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['src/a.js'])
    useIde.getState().answerLeave('cancel')
    await pending
    expect(useIde.getState().tabs).toEqual(['src/a.js', 'src/clean.js', 'src2/a.js', 'other.js'])
    expect(useIde.getState().activePath).toBe('src/a.js')
    expect(useIde.getState().buffers['src/a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['src/clean.js']).toEqual({ content: 'c0', saved: 'c0' })
    expect(useIde.getState().buffers['src2/a.js']).toEqual({ content: 's1', saved: 's0' })
    expect(useIde.getState().buffers['other.js']).toEqual({ content: 'o1', saved: 'o0' })
    expect(await workspace.read('src/a.js')).toBe('a0')
    expect(await workspace.read('src/clean.js')).toBe('c0')
    expect(await workspace.read('src2/a.js')).toBe('s0')
    expect(await workspace.read('other.js')).toBe('o0')
  })

  it('deletes a dirty folder and leaves siblings that were not inside it', async () => {
    installBrowser()
    const workspace = armFolder()
    const pending = useIde.getState().deletePath('src')
    useIde.getState().answerLeave('discard')
    await pending
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual(['src2/a.js', 'other.js'])
    expect(useIde.getState().activePath).toBe('other.js')
    expect(useIde.getState().buffers['src/a.js']).toBeUndefined()
    expect(useIde.getState().buffers['src/clean.js']).toBeUndefined()
    expect(useIde.getState().buffers['src2/a.js']).toEqual({ content: 's1', saved: 's0' })
    expect(useIde.getState().buffers['other.js']).toEqual({ content: 'o1', saved: 'o0' })
    expect(await workspace.exists('src')).toBe(false)
    expect(await workspace.exists('src/a.js')).toBe(false)
    expect(await workspace.exists('src/clean.js')).toBe(false)
    expect(await workspace.read('src2/a.js')).toBe('s0')
    expect(await workspace.read('other.js')).toBe('o0')

    flushPersistedState()
    const stored = readStored()
    expect(stored.tabs).toEqual(['src2/a.js', 'other.js'])
    expect(stored.drafts).toEqual({ 'src2/a.js': 's1', 'other.js': 'o1' })
    expect(stored.files?.['src/a.js']).toBeUndefined()
    expect(stored.files?.['src/clean.js']).toBeUndefined()
    expect(stored.files?.['src2/a.js']).toBe('s0')
    expect(stored.files?.['other.js']).toBe('o0')

    useIde.setState({ buffers: {}, tabs: [], activePath: null, ready: false })
    await useIde.getState().boot()
    expect(useIde.getState().tabs).toEqual(['src2/a.js', 'other.js'])
    expect(useIde.getState().buffers['src/a.js']).toBeUndefined()
    expect(useIde.getState().buffers['src/clean.js']).toBeUndefined()
    expect(useIde.getState().buffers['src2/a.js']).toEqual({ content: 's1', saved: 's0' })
    expect(useIde.getState().buffers['other.js']).toEqual({ content: 'o1', saved: 'o0' })
  })
})

function readStored(): { drafts?: Record<string, string>; tabs?: string[]; files?: Record<string, string> | null } {
  return JSON.parse(localStorage.getItem('super-agent.v1') ?? '{}') as {
    drafts?: Record<string, string>
    tabs?: string[]
    files?: Record<string, string> | null
  }
}
