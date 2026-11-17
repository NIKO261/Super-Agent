import { afterEach, describe, expect, it, vi } from 'vitest'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { flushPersistedState, useIde } from './store'

const timers = new Set<ReturnType<typeof setTimeout>>()

function installBrowser() {
  const jar = new Map<string, string>()
  const listeners = new Map<string, Set<() => void>>()
  const add = (type: string, listener: () => void) => {
    const group = listeners.get(type) ?? new Set()
    group.add(listener)
    listeners.set(type, group)
  }
  const remove = (type: string, listener: () => void) => {
    listeners.get(type)?.delete(listener)
  }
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
  const doc = {
    visibilityState: 'visible',
    addEventListener: add,
    removeEventListener: remove,
  }
  vi.stubGlobal('document', doc)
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
    addEventListener: add,
    removeEventListener: remove,
  })
  const browser = {
    fire(type: string) {
      for (const listener of listeners.get(type) ?? []) listener()
    },
    hide() {
      doc.visibilityState = 'hidden'
      browser.fire('visibilitychange')
    },
  }
  return browser
}

function remember(files: Record<string, string>, tabs: string[], activePath: string, drafts: Record<string, string>) {
  setWorkspace(new MemoryWorkspace(files))
  const buffers = Object.fromEntries(tabs.map((path) => [path, { content: drafts[path] ?? files[path] ?? '', saved: files[path] ?? '' }]))
  useIde.setState({
    tabs,
    activePath,
    buffers,
    running: false,
    ready: true,
    status: '',
  })
  flushPersistedState()
}

async function restartAndBoot() {
  useIde.setState({
    buffers: {},
    tabs: [],
    activePath: null,
    entries: {},
    expanded: { '': true },
    ready: false,
    status: '',
  })
  await useIde.getState().boot()
}

afterEach(() => {
  flushPersistedState()
  for (const id of timers) clearTimeout(id)
  timers.clear()
  vi.unstubAllGlobals()
  replaceWithSample()
  useIde.setState({
    ready: false,
    entries: {},
    expanded: { '': true },
    tabs: [],
    activePath: null,
    buffers: {},
    status: '',
    running: false,
    closeArmed: null,
    leavePrompt: null,
    projectPrompt: null,
  })
})

describe('unsaved drafts survive a restart', () => {
  it('restores every dirty tab and keeps the active file', async () => {
    installBrowser()
    remember(
      { 'src/a.js': 'disk-a', 'src/b.js': 'disk-b' },
      ['src/a.js', 'src/b.js'],
      'src/a.js',
      { 'src/a.js': 'draft-a', 'src/b.js': 'draft-b' },
    )
    await restartAndBoot()

    const state = useIde.getState()
    expect(state.tabs).toEqual(['src/a.js', 'src/b.js'])
    expect(state.activePath).toBe('src/a.js')
    expect(state.buffers['src/a.js']).toEqual({ content: 'draft-a', saved: 'disk-a' })
    expect(state.buffers['src/b.js']).toEqual({ content: 'draft-b', saved: 'disk-b' })

    await useIde.getState().openPath('src/b.js')
    expect(useIde.getState().activePath).toBe('src/b.js')
    expect(useIde.getState().buffers['src/b.js']).toEqual({ content: 'draft-b', saved: 'disk-b' })
    expect(useIde.getState().buffers['src/a.js']).toEqual({ content: 'draft-a', saved: 'disk-a' })
  })

  it('skips a missing draft without dropping the other unsaved files', async () => {
    installBrowser()
    remember(
      { 'src/keep.js': 'disk-keep', 'src/active.js': 'disk-active' },
      ['src/keep.js', 'src/active.js', 'src/missing.js'],
      'src/active.js',
      { 'src/keep.js': 'draft-keep', 'src/active.js': 'draft-active', 'src/missing.js': 'draft-missing' },
    )
    await restartAndBoot()

    const state = useIde.getState()
    expect(state.tabs).toEqual(['src/keep.js', 'src/active.js', 'src/missing.js'])
    expect(state.activePath).toBe('src/active.js')
    expect(state.buffers['src/keep.js']).toEqual({ content: 'draft-keep', saved: 'disk-keep' })
    expect(state.buffers['src/active.js']).toEqual({ content: 'draft-active', saved: 'disk-active' })
    expect(state.buffers['src/missing.js']).toBeUndefined()
    expect(state.status).toContain('src/missing.js')

    await useIde.getState().openPath('src/keep.js')
    expect(useIde.getState().buffers['src/keep.js']).toEqual({ content: 'draft-keep', saved: 'disk-keep' })
    expect(useIde.getState().buffers['src/active.js']).toEqual({ content: 'draft-active', saved: 'disk-active' })
  })

  it('does not bring back edits the user discarded before quit', async () => {
    const browser = installBrowser()
    remember(
      { 'src/a.js': 'disk-a', 'src/b.js': 'disk-b' },
      ['src/a.js', 'src/b.js'],
      'src/a.js',
      { 'src/a.js': 'draft-a', 'src/b.js': 'draft-b' },
    )
    await restartAndBoot()
    useIde.getState().discardUnsaved()
    browser.fire('pagehide')
    const stored = globalThis.localStorage.getItem('super-agent.v1') ?? ''
    expect(stored).not.toContain('draft-a')
    expect(stored).not.toContain('draft-b')

    await restartAndBoot()
    expect(useIde.getState().buffers['src/a.js']).toEqual({ content: 'disk-a', saved: 'disk-a' })
    await useIde.getState().openPath('src/b.js')
    expect(useIde.getState().buffers['src/b.js']).toEqual({ content: 'disk-b', saved: 'disk-b' })
  })

  it('flushes the latest keystrokes on pagehide before the persist debounce', async () => {
    const browser = installBrowser()
    remember({ 'src/a.js': 'disk-a' }, ['src/a.js'], 'src/a.js', {})
    await restartAndBoot()
    useIde.getState().onUserEdit('src/a.js', 'draft-a')
    browser.fire('pagehide')

    const stored = globalThis.localStorage.getItem('super-agent.v1') ?? ''
    expect(stored).toContain('draft-a')

    await restartAndBoot()
    expect(useIde.getState().activePath).toBe('src/a.js')
    expect(useIde.getState().buffers['src/a.js']).toEqual({ content: 'draft-a', saved: 'disk-a' })
  })

  it('flushes when the page is hidden and not when it stays visible', async () => {
    const browser = installBrowser()
    remember({ 'src/a.js': 'disk-a' }, ['src/a.js'], 'src/a.js', {})
    await restartAndBoot()
    useIde.getState().onUserEdit('src/a.js', 'draft-hidden')
    browser.fire('visibilitychange')
    expect(globalThis.localStorage.getItem('super-agent.v1') ?? '').not.toContain('draft-hidden')
    browser.hide()
    expect(globalThis.localStorage.getItem('super-agent.v1') ?? '').toContain('draft-hidden')
  })
})
