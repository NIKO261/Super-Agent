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

describe('closing a dirty tab', () => {
  it('closes a clean tab immediately and leaves the other dirty tabs alone', async () => {
    armDirty()
    await useIde.getState().closeTab('c.js')
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js'])
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().buffers['a.js']?.content).toBe('a1')
    expect(useIde.getState().buffers['c.js']).toBeUndefined()
  })

  it('asks once, and only about the file being closed', async () => {
    armDirty()
    const pending = useIde.getState().closeTab('a.js')
    const prompt = useIde.getState().leavePrompt
    expect(prompt?.reason).toBe('tab')
    expect(prompt?.paths).toEqual(['a.js'])
    const second = useIde.getState().closeTab('a.js')
    const other = useIde.getState().closeTab('b.js')
    await second
    await other
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js'])
    expect(useIde.getState().leavePrompt?.reason).toBe('tab')
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
    useIde.getState().answerLeave('cancel')
    await pending
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(useIde.getState().leavePrompt).toBeNull()
  })

  it('stays on cancel and keeps the edits', async () => {
    const workspace = armDirty()
    const pending = useIde.getState().closeTab('a.js')
    useIde.getState().answerLeave('cancel')
    await pending
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(await workspace.read('a.js')).toBe('a0')
    expect(await workspace.read('b.js')).toBe('b0')
  })

  it('discard closes only that tab and does not restore the draft later', async () => {
    installBrowser()
    const workspace = armDirty()
    const pending = useIde.getState().closeTab('a.js')
    useIde.getState().answerLeave('discard')
    await pending
    expect(useIde.getState().tabs).toEqual(['b.js', 'c.js'])
    expect(useIde.getState().activePath).toBe('c.js')
    expect(useIde.getState().buffers['a.js']).toBeUndefined()
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(await workspace.read('a.js')).toBe('a0')
    expect(await workspace.read('b.js')).toBe('b0')

    const stored = JSON.parse(localStorage.getItem('super-agent.v1') ?? '{}') as { drafts?: Record<string, string>; tabs?: string[] }
    expect(stored.tabs).toEqual(['b.js', 'c.js'])
    expect(stored.drafts).toEqual({ 'b.js': 'b1' })

    useIde.setState({ buffers: {}, tabs: [], activePath: null, ready: false })
    await useIde.getState().boot()
    expect(useIde.getState().tabs).toEqual(['b.js', 'c.js'])
    expect(useIde.getState().buffers['a.js']).toBeUndefined()
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    await useIde.getState().openPath('a.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a0', saved: 'a0' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
  })

  it('saves only that file, then closes it when the buffer is clean', async () => {
    const workspace = armDirty()
    const written: string[] = []
    workspace.write = async (path, content) => {
      written.push(path)
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const pending = useIde.getState().closeTab('a.js')
    useIde.getState().answerLeave('save')
    await pending
    expect(written).toEqual(['a.js'])
    expect(await workspace.read('a.js')).toBe('a1')
    expect(await workspace.read('b.js')).toBe('b0')
    expect(useIde.getState().tabs).toEqual(['b.js', 'c.js'])
    expect(useIde.getState().buffers['a.js']).toBeUndefined()
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(useIde.getState().status).toBe('已保存')
  })

  it('keeps later keystrokes unsaved and leaves the tab open', async () => {
    const workspace = armDirty()
    workspace.write = async (path, content) => {
      if (path === 'a.js') useIde.getState().onUserEdit('a.js', 'a2')
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const pending = useIde.getState().closeTab('a.js')
    useIde.getState().answerLeave('save')
    await pending
    expect(await workspace.read('a.js')).toBe('a1')
    expect(await workspace.read('b.js')).toBe('b0')
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a2', saved: 'a1' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
  })

  it('keeps the tab and the text when the save fails', async () => {
    const workspace = armDirty()
    const written: string[] = []
    workspace.write = async (path, content) => {
      written.push(path)
      if (path === 'a.js') throw new Error('disk full')
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const pending = useIde.getState().closeTab('a.js')
    useIde.getState().answerLeave('save')
    await pending
    expect(written).toEqual(['a.js'])
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(await workspace.read('a.js')).toBe('a0')
    expect(useIde.getState().status).toContain('没保存成功')
    expect(useIde.getState().status).toContain('a.js')
    expect(useIde.getState().status).toContain('修改还在')

    const again = useIde.getState().closeTab('a.js')
    expect(useIde.getState().leavePrompt?.reason).toBe('tab')
    useIde.getState().answerLeave('cancel')
    await again
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
  })

  it('does not open a tab prompt while a leave prompt is already open', async () => {
    armDirty()
    let choice: string | null = null
    useIde.setState({
      leavePrompt: {
        paths: ['a.js', 'b.js'],
        reason: 'switch',
        resolve: (value) => {
          choice = value
        },
      },
    })
    await useIde.getState().closeTab('a.js')
    expect(useIde.getState().leavePrompt?.reason).toBe('switch')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js', 'b.js'])
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
    expect(choice).toBeNull()
    useIde.getState().answerLeave('cancel')
  })

  it('still saves the active file in place', async () => {
    const workspace = armDirty()
    await useIde.getState().save()
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js'])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(await workspace.read('a.js')).toBe('a1')
    expect(await workspace.read('b.js')).toBe('b0')
  })
})
