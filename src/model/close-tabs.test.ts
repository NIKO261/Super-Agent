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

function arm(activePath: string | null = 'b.js') {
  const workspace = new MemoryWorkspace({ 'a.js': 'a0', 'b.js': 'b0', 'c.js': 'c0', 'd.js': 'd0' })
  setWorkspace(workspace)
  useIde.setState({
    running: false,
    ready: true,
    tabs: ['a.js', 'b.js', 'c.js', 'd.js'],
    activePath,
    buffers: {
      'a.js': { content: 'a1', saved: 'a0' },
      'b.js': { content: 'b0', saved: 'b0' },
      'c.js': { content: 'c1', saved: 'c0' },
      'd.js': { content: 'd0', saved: 'd0' },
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

describe('closing saved tabs', () => {
  it('closes clean tabs immediately and leaves dirty tabs and drafts alone', async () => {
    installBrowser()
    const workspace = arm('b.js')
    await useIde.getState().closeSavedTabs()
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual(['a.js', 'c.js'])
    expect(useIde.getState().activePath).toBe('c.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['c.js']).toEqual({ content: 'c1', saved: 'c0' })
    expect(useIde.getState().buffers['b.js']).toBeUndefined()
    expect(useIde.getState().buffers['d.js']).toBeUndefined()
    expect(await workspace.read('a.js')).toBe('a0')
    expect(await workspace.read('b.js')).toBe('b0')
    expect(await workspace.read('c.js')).toBe('c0')

    const stored = JSON.parse(localStorage.getItem('super-agent.v1') ?? '{}') as { drafts?: Record<string, string>; tabs?: string[] }
    expect(stored.tabs).toEqual(['a.js', 'c.js'])
    expect(stored.drafts).toEqual({ 'a.js': 'a1', 'c.js': 'c1' })

    useIde.setState({ buffers: {}, tabs: [], activePath: null, ready: false })
    await useIde.getState().boot()
    expect(useIde.getState().tabs).toEqual(['a.js', 'c.js'])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['c.js']).toEqual({ content: 'c1', saved: 'c0' })
    expect(useIde.getState().buffers['b.js']).toBeUndefined()
  })
})

describe('closing other tabs', () => {
  it('closes clean others immediately and keeps the chosen tab', async () => {
    const workspace = arm('a.js')
    useIde.setState((state) => ({
      buffers: { ...state.buffers, 'c.js': { content: 'c0', saved: 'c0' } },
    }))
    await useIde.getState().closeOtherTabs('a.js')
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual(['a.js'])
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['c.js']).toBeUndefined()
    expect(await workspace.read('a.js')).toBe('a0')
    expect(await workspace.read('c.js')).toBe('c0')
  })

  it('asks once about the dirty others, and cancel closes nothing', async () => {
    const workspace = arm('c.js')
    useIde.setState((state) => ({
      buffers: { ...state.buffers, 'b.js': { content: 'b1', saved: 'b0' } },
    }))
    const pending = useIde.getState().closeOtherTabs('c.js')
    const prompt = useIde.getState().leavePrompt
    expect(prompt?.reason).toBe('tab')
    expect(prompt?.paths).toEqual(['a.js', 'b.js'])
    const again = useIde.getState().closeOtherTabs('c.js')
    const all = useIde.getState().closeAllTabs()
    const saved = useIde.getState().closeSavedTabs()
    await again
    await all
    await saved
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js', 'b.js'])
    expect(useIde.getState().leavePrompt?.reason).toBe('tab')
    useIde.getState().answerLeave('cancel')
    await pending
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js', 'd.js'])
    expect(useIde.getState().activePath).toBe('c.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(useIde.getState().buffers['c.js']).toEqual({ content: 'c1', saved: 'c0' })
    expect(await workspace.read('a.js')).toBe('a0')
    expect(useIde.getState().leavePrompt).toBeNull()
  })

  it('discard closes the others and drops only those drafts', async () => {
    installBrowser()
    const workspace = arm('b.js')
    const pending = useIde.getState().closeOtherTabs('c.js')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js'])
    useIde.getState().answerLeave('discard')
    await pending
    expect(useIde.getState().tabs).toEqual(['c.js'])
    expect(useIde.getState().activePath).toBe('c.js')
    expect(useIde.getState().buffers).toEqual({ 'c.js': { content: 'c1', saved: 'c0' } })
    expect(await workspace.read('a.js')).toBe('a0')
    expect(await workspace.read('c.js')).toBe('c0')
    const stored = JSON.parse(localStorage.getItem('super-agent.v1') ?? '{}') as { drafts?: Record<string, string>; tabs?: string[] }
    expect(stored.tabs).toEqual(['c.js'])
    expect(stored.drafts).toEqual({ 'c.js': 'c1' })
  })

  it('saves only the dirty others, then closes every other tab', async () => {
    const workspace = arm('a.js')
    useIde.setState((state) => ({
      buffers: { ...state.buffers, 'b.js': { content: 'b1', saved: 'b0' } },
    }))
    const written: string[] = []
    workspace.write = async (path, content) => {
      written.push(`${path}:${content}`)
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const pending = useIde.getState().closeOtherTabs('c.js')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js', 'b.js'])
    useIde.getState().answerLeave('save')
    await pending
    expect(written).toEqual(['a.js:a1', 'b.js:b1'])
    expect(await workspace.read('a.js')).toBe('a1')
    expect(await workspace.read('b.js')).toBe('b1')
    expect(await workspace.read('c.js')).toBe('c0')
    expect(useIde.getState().tabs).toEqual(['c.js'])
    expect(useIde.getState().activePath).toBe('c.js')
    expect(useIde.getState().buffers).toEqual({ 'c.js': { content: 'c1', saved: 'c0' } })
    expect(useIde.getState().status).toBe('已保存')
  })

  it('does not close a dirty other until the user answers', async () => {
    arm('a.js')
    const pending = useIde.getState().closeOtherTabs('a.js')
    expect(useIde.getState().leavePrompt?.reason).toBe('tab')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['c.js'])
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js', 'd.js'])
    useIde.getState().answerLeave('cancel')
    await pending
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js', 'd.js'])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['c.js']).toEqual({ content: 'c1', saved: 'c0' })
  })

  it('keeps every other tab when a keystroke lands during the save', async () => {
    const workspace = arm('d.js')
    workspace.write = async (path, content) => {
      if (path === 'a.js') useIde.getState().onUserEdit('a.js', 'a2')
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const pending = useIde.getState().closeOtherTabs('c.js')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js'])
    useIde.getState().answerLeave('save')
    await pending
    expect(await workspace.read('a.js')).toBe('a1')
    expect(await workspace.read('c.js')).toBe('c0')
    expect(useIde.getState().tabs).toEqual(['a.js', 'c.js'])
    expect(useIde.getState().activePath).toBe('c.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a2', saved: 'a1' })
    expect(useIde.getState().buffers['c.js']).toEqual({ content: 'c1', saved: 'c0' })
    expect(useIde.getState().buffers['b.js']).toBeUndefined()
    expect(useIde.getState().buffers['d.js']).toBeUndefined()
  })

  it('closes nothing when a later dirty other fails to save', async () => {
    const workspace = arm('d.js')
    useIde.setState((state) => ({
      buffers: { ...state.buffers, 'b.js': { content: 'b1', saved: 'b0' } },
    }))
    const written: string[] = []
    workspace.write = async (path, content) => {
      written.push(path)
      if (path === 'b.js') throw new Error('disk full')
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const pending = useIde.getState().closeOtherTabs('c.js')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js', 'b.js'])
    useIde.getState().answerLeave('save')
    await pending
    expect(written).toEqual(['a.js', 'b.js'])
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js', 'd.js'])
    expect(useIde.getState().activePath).toBe('d.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(useIde.getState().buffers['c.js']).toEqual({ content: 'c1', saved: 'c0' })
    expect(useIde.getState().buffers['d.js']).toEqual({ content: 'd0', saved: 'd0' })
    expect(await workspace.read('a.js')).toBe('a1')
    expect(await workspace.read('b.js')).toBe('b0')
    expect(await workspace.read('c.js')).toBe('c0')
    expect(useIde.getState().status).toContain('没保存成功')
    expect(useIde.getState().status).toContain('b.js')
    expect(useIde.getState().status).toContain('修改还在')
    expect(useIde.getState().leavePrompt).toBeNull()
  })
})

describe('closing every tab', () => {
  it('closes immediately when every tab is clean', async () => {
    arm('b.js')
    useIde.setState((state) => ({
      buffers: {
        'a.js': { content: 'a0', saved: 'a0' },
        'b.js': { content: 'b0', saved: 'b0' },
        'c.js': { content: 'c0', saved: 'c0' },
        'd.js': { content: 'd0', saved: 'd0' },
      },
      tabs: state.tabs,
    }))
    await useIde.getState().closeAllTabs()
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual([])
    expect(useIde.getState().activePath).toBeNull()
    expect(useIde.getState().buffers).toEqual({})
  })

  it('stays on cancel', async () => {
    const workspace = arm('b.js')
    const pending = useIde.getState().closeAllTabs()
    expect(useIde.getState().leavePrompt?.reason).toBe('tab')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js', 'c.js'])
    useIde.getState().answerLeave('cancel')
    await pending
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js', 'd.js'])
    expect(useIde.getState().activePath).toBe('b.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['c.js']).toEqual({ content: 'c1', saved: 'c0' })
    expect(await workspace.read('a.js')).toBe('a0')
  })

  it('discard closes every tab and drops the drafts', async () => {
    installBrowser()
    const workspace = arm('c.js')
    const pending = useIde.getState().closeAllTabs()
    useIde.getState().answerLeave('discard')
    await pending
    expect(useIde.getState().tabs).toEqual([])
    expect(useIde.getState().activePath).toBeNull()
    expect(useIde.getState().buffers).toEqual({})
    expect(await workspace.read('a.js')).toBe('a0')
    expect(await workspace.read('c.js')).toBe('c0')
    const stored = JSON.parse(localStorage.getItem('super-agent.v1') ?? '{}') as { drafts?: Record<string, string>; tabs?: string[] }
    expect(stored.tabs).toEqual([])
    expect(stored.drafts).toEqual({})
  })

  it('saves every dirty tab, then closes them all', async () => {
    const workspace = arm('b.js')
    const written: string[] = []
    workspace.write = async (path, content) => {
      written.push(`${path}:${content}`)
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const pending = useIde.getState().closeAllTabs()
    useIde.getState().answerLeave('save')
    await pending
    expect(written).toEqual(['a.js:a1', 'c.js:c1'])
    expect(await workspace.read('b.js')).toBe('b0')
    expect(useIde.getState().tabs).toEqual([])
    expect(useIde.getState().activePath).toBeNull()
    expect(useIde.getState().buffers).toEqual({})
    expect(useIde.getState().status).toBe('已保存')
  })

  it('keeps every tab when the save fails', async () => {
    const workspace = arm('b.js')
    const written: string[] = []
    workspace.write = async (path, content) => {
      written.push(path)
      if (path === 'a.js') throw new Error('disk full')
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const pending = useIde.getState().closeAllTabs()
    useIde.getState().answerLeave('save')
    await pending
    expect(written).toEqual(['a.js'])
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js', 'd.js'])
    expect(useIde.getState().activePath).toBe('b.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['c.js']).toEqual({ content: 'c1', saved: 'c0' })
    expect(await workspace.read('a.js')).toBe('a0')
    expect(await workspace.read('c.js')).toBe('c0')
    expect(useIde.getState().status).toContain('没保存成功')
    expect(useIde.getState().status).toContain('a.js')
    expect(useIde.getState().status).toContain('修改还在')
  })
})

describe('batch close while a sheet is already open', () => {
  it('ignores close all, close others, and close saved', async () => {
    arm('a.js')
    let choice: string | null = null
    useIde.setState({
      leavePrompt: {
        paths: ['a.js', 'c.js'],
        reason: 'switch',
        resolve: (value) => {
          choice = value
        },
      },
    })
    await useIde.getState().closeAllTabs()
    await useIde.getState().closeOtherTabs('b.js')
    await useIde.getState().closeSavedTabs()
    expect(useIde.getState().leavePrompt?.reason).toBe('switch')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js', 'c.js'])
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js', 'd.js'])
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b0', saved: 'b0' })
    expect(choice).toBeNull()
    useIde.getState().answerLeave('cancel')
  })

  it('ignores a batch close while a single tab save is still writing', async () => {
    const workspace = arm('b.js')
    let resolveWrite: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      resolveWrite = resolve
    })
    workspace.write = async (path, content) => {
      await gate
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const pending = useIde.getState().closeTab('a.js')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js'])
    useIde.getState().answerLeave('save')
    await Promise.resolve()
    await useIde.getState().closeAllTabs()
    await useIde.getState().closeOtherTabs('c.js')
    await useIde.getState().closeSavedTabs()
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js', 'd.js'])
    resolveWrite()
    await pending
    expect(useIde.getState().tabs).toEqual(['b.js', 'c.js', 'd.js'])
    expect(useIde.getState().activePath).toBe('b.js')
    expect(useIde.getState().buffers['a.js']).toBeUndefined()
    expect(useIde.getState().buffers['c.js']).toEqual({ content: 'c1', saved: 'c0' })
    expect(useIde.getState().buffers['d.js']).toEqual({ content: 'd0', saved: 'd0' })
  })
})

describe('save all', () => {
  it('writes every dirty file and does not close tabs', async () => {
    const workspace = arm('b.js')
    const written: string[] = []
    workspace.write = async (path, content) => {
      written.push(`${path}:${content}`)
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const saved = await useIde.getState().saveAll()
    expect(saved).toBe(true)
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(written).toEqual(['a.js:a1', 'c.js:c1'])
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js', 'd.js'])
    expect(useIde.getState().activePath).toBe('b.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b0', saved: 'b0' })
    expect(useIde.getState().buffers['c.js']).toEqual({ content: 'c1', saved: 'c1' })
    expect(await workspace.read('b.js')).toBe('b0')
    expect(await workspace.read('d.js')).toBe('d0')
    expect(useIde.getState().status).toBe('已保存')
  })

  it('leaves later files dirty when a write fails midway', async () => {
    const workspace = arm('a.js')
    useIde.setState((state) => ({
      buffers: { ...state.buffers, 'b.js': { content: 'b1', saved: 'b0' } },
    }))
    const written: string[] = []
    workspace.write = async (path, content) => {
      written.push(path)
      if (path === 'b.js') throw new Error('disk full')
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const saved = await useIde.getState().saveAll()
    expect(saved).toBe(false)
    expect(written).toEqual(['a.js', 'b.js'])
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js', 'c.js', 'd.js'])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(useIde.getState().buffers['c.js']).toEqual({ content: 'c1', saved: 'c0' })
    expect(await workspace.read('a.js')).toBe('a1')
    expect(await workspace.read('b.js')).toBe('b0')
    expect(await workspace.read('c.js')).toBe('c0')
    expect(useIde.getState().status).toContain('没保存成功')
    expect(useIde.getState().status).toContain('b.js')
    expect(useIde.getState().status).toContain('修改还在')
  })
})
