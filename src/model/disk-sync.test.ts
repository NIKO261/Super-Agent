import { afterEach, describe, expect, it, vi } from 'vitest'
import { currentWorkspace, replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { dirsToRefresh, reconcileBuffer } from './disk-sync'
import { flushPersistedState, resetDiskSyncForTests, syncWorkspaceFromDisk, useIde, workspaceIo } from './store'
import type { BufferState } from './types'

const timers = new Set<ReturnType<typeof setTimeout>>()

function installBrowser() {
  const jar = new Map<string, string>()
  const listeners = new Map<string, Set<() => void>>()
  const add = (type: string, listener: () => void) => {
    const group = listeners.get(type) ?? new Set()
    group.add(listener)
    listeners.set(type, group)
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
    removeEventListener: (type: string, listener: () => void) => listeners.get(type)?.delete(listener),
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
    removeEventListener: (type: string, listener: () => void) => listeners.get(type)?.delete(listener),
  })
  return {
    fire(type: string) {
      for (const listener of listeners.get(type) ?? []) listener()
    },
    show() {
      doc.visibilityState = 'visible'
      this.fire('visibilitychange')
    },
    hide() {
      doc.visibilityState = 'hidden'
      this.fire('visibilitychange')
    },
  }
}

function arm(workspace: MemoryWorkspace, patch: {
  tabs: string[]
  activePath: string | null
  buffers: Record<string, BufferState>
  expanded?: Record<string, boolean>
  externalToken?: number
}) {
  setWorkspace(workspace)
  useIde.setState({
    ready: true,
    entries: {},
    expanded: patch.expanded ?? { '': true },
    tabs: patch.tabs,
    activePath: patch.activePath,
    buffers: patch.buffers,
    externalToken: patch.externalToken ?? 1,
    leavePrompt: null,
    projectPrompt: null,
    diskPrompt: null,
    review: null,
    pendingPs: null,
    status: '',
    running: false,
    settings: { ...useIde.getState().settings, confirmTerminal: false },
  })
  return workspace
}

afterEach(() => {
  if (useIde.getState().leavePrompt) useIde.getState().answerLeave('cancel')
  if (useIde.getState().projectPrompt) useIde.getState().cancelProjectName()
  if (useIde.getState().diskPrompt) useIde.getState().answerDisk('stay')
  resetDiskSyncForTests()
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
    externalToken: 0,
    status: '',
    running: false,
    leavePrompt: null,
    projectPrompt: null,
    diskPrompt: null,
    review: null,
    pendingPs: null,
  })
})

describe('reconcile one buffer with disk', () => {
  it('reloads a clean buffer, adopts a matching draft, and keeps a conflicting draft', () => {
    expect(reconcileBuffer({ content: 'old', saved: 'old' }, 'new')).toEqual({ kind: 'reload', text: 'new' })
    expect(reconcileBuffer({ content: 'same', saved: 'old' }, 'same')).toEqual({ kind: 'adopt', text: 'same' })
    expect(reconcileBuffer({ content: 'mine', saved: 'old' }, 'disk')).toEqual({ kind: 'conflict', text: 'disk' })
    expect(reconcileBuffer({ content: 'mine', saved: 'old' }, 'old')).toEqual({ kind: 'same' })
    expect(reconcileBuffer({ content: 'mine', saved: 'old' }, 'disk', 'disk')).toEqual({ kind: 'same' })
    expect(reconcileBuffer({ content: 'old', saved: 'old' }, undefined)).toEqual({ kind: 'close' })
    expect(reconcileBuffer({ content: 'mine', saved: 'old' }, undefined)).toEqual({ kind: 'missing' })
  })

  it('refreshes the root, loaded directories, and expanded directories', () => {
    expect(dirsToRefresh({ '': [], src: [] }, { '': true, src: true, lib: false })).toEqual(['', 'src'])
    expect(dirsToRefresh({ '': [], lib: [] }, { '': true })).toEqual(['', 'lib'])
  })
})

describe('sync open editors with disk', () => {
  it('reloads a clean tab when disk changes and does not write', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0', 'b.js': 'b0' }), {
      tabs: ['a.js', 'b.js'],
      activePath: 'a.js',
      buffers: {
        'a.js': { content: 'a0', saved: 'a0' },
        'b.js': { content: 'b0', saved: 'b0' },
      },
      externalToken: 4,
    })
    const writes: string[] = []
    workspace.write = async (path, content) => {
      writes.push(path)
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'a1')
    await syncWorkspaceFromDisk()
    expect(writes).toEqual([])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b0', saved: 'b0' })
    expect(useIde.getState().externalToken).toBe(5)
    expect(await workspace.read('a.js')).toBe('a1')
    expect(useIde.getState().status).toContain('a.js')
  })

  it('does not overwrite a dirty tab when disk differs from both copies', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'old' }), {
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'mine', saved: 'old' } },
      externalToken: 2,
    })
    await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'disk')
    const pending = syncWorkspaceFromDisk()
    await vi.waitFor(() => expect(useIde.getState().diskPrompt?.paths).toEqual(['a.js']))
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'mine', saved: 'old' })
    expect(await workspace.read('a.js')).toBe('disk')
    const again = syncWorkspaceFromDisk()
    expect(useIde.getState().diskPrompt?.paths).toEqual(['a.js'])
    useIde.getState().answerDisk('stay')
    await pending
    await again
    expect(useIde.getState().diskPrompt).toBeNull()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'mine', saved: 'old' })
    expect(useIde.getState().externalToken).toBe(2)
    expect(await workspace.read('a.js')).toBe('disk')
    expect(useIde.getState().status).toContain('没有写入磁盘')
    await syncWorkspaceFromDisk()
    expect(useIde.getState().diskPrompt).toBeNull()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'mine', saved: 'old' })
  })

  it('reloads when the user chooses the disk copy', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'old', 'b.js': 'b0' }), {
      tabs: ['a.js', 'b.js'],
      activePath: 'a.js',
      buffers: {
        'a.js': { content: 'mine', saved: 'old' },
        'b.js': { content: 'also', saved: 'b0' },
      },
    })
    await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'disk-a')
    await MemoryWorkspace.prototype.write.call(workspace, 'b.js', 'disk-b')
    const pending = syncWorkspaceFromDisk()
    await vi.waitFor(() => expect(useIde.getState().diskPrompt?.paths).toEqual(['a.js', 'b.js']))
    useIde.getState().answerDisk('reload')
    await pending
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'disk-a', saved: 'disk-a' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'disk-b', saved: 'disk-b' })
    expect(await workspace.read('a.js')).toBe('disk-a')
    expect(useIde.getState().status).toContain('重新加载')
  })

  it('marks a dirty tab clean when disk already matches the editor', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'old' }), {
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'mine', saved: 'old' } },
      externalToken: 7,
    })
    await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'mine')
    await syncWorkspaceFromDisk()
    expect(useIde.getState().diskPrompt).toBeNull()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'mine', saved: 'mine' })
    expect(useIde.getState().externalToken).toBe(7)
    expect(useIde.getState().status).toContain('磁盘一致')
  })

  it('closes a missing clean tab and keeps a missing dirty buffer', async () => {
    const workspace = arm(new MemoryWorkspace({ 'clean.js': 'c0', 'dirty.js': 'd0' }), {
      tabs: ['clean.js', 'dirty.js'],
      activePath: 'clean.js',
      buffers: {
        'clean.js': { content: 'c0', saved: 'c0' },
        'dirty.js': { content: 'draft', saved: 'd0' },
      },
    })
    await workspace.remove('clean.js')
    await workspace.remove('dirty.js')
    await syncWorkspaceFromDisk()
    expect(useIde.getState().tabs).toEqual(['dirty.js'])
    expect(useIde.getState().activePath).toBe('dirty.js')
    expect(useIde.getState().buffers['clean.js']).toBeUndefined()
    expect(useIde.getState().buffers['dirty.js']).toEqual({ content: 'draft', saved: 'd0' })
    expect(useIde.getState().diskPrompt).toBeNull()
    expect(useIde.getState().status).toContain('dirty.js')
    expect(useIde.getState().status).toContain('未保存的修改还在')
    await expect(workspace.read('dirty.js')).rejects.toThrow(/not found/)
  })

  it('refreshes the tree and clean buffers after a failed exec', async () => {
    const workspace = arm(new MemoryWorkspace({ 'src/a.js': 'a0', 'src/gone.js': 'g0', 'keep.js': 'k0' }), {
      tabs: ['src/a.js', 'src/gone.js', 'keep.js'],
      activePath: 'src/a.js',
      buffers: {
        'src/a.js': { content: 'a0', saved: 'a0' },
        'src/gone.js': { content: 'g0', saved: 'g0' },
        'keep.js': { content: 'dirty', saved: 'k0' },
      },
      expanded: { '': true, src: true },
    })
    await useIde.getState().refreshDir('')
    await useIde.getState().refreshDir('src')
    workspace.exec = async () => {
      await MemoryWorkspace.prototype.write.call(workspace, 'src/a.js', 'a1')
      await workspace.createFile('src/new.js', 'n')
      await workspace.remove('src/gone.js')
      return { code: 1, output: 'failed' }
    }
    const signal = new AbortController().signal
    const result = await workspaceIo(signal).exec('ps echo', signal)
    expect(result).toEqual({ code: 1, output: 'failed' })
    expect(useIde.getState().buffers['src/a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(useIde.getState().buffers['src/gone.js']).toBeUndefined()
    expect(useIde.getState().tabs).toEqual(['src/a.js', 'keep.js'])
    expect(useIde.getState().buffers['keep.js']).toEqual({ content: 'dirty', saved: 'k0' })
    const names = (useIde.getState().entries.src ?? []).map((entry) => entry.name)
    expect(names).toContain('a.js')
    expect(names).toContain('new.js')
    expect(names).not.toContain('gone.js')
    expect(await workspace.read('keep.js')).toBe('k0')
    expect(await workspace.read('src/new.js')).toBe('n')
  })

  it('still refreshes when the command throws', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), {
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'a0', saved: 'a0' } },
    })
    workspace.exec = async () => {
      await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'x')
      throw new Error('boom')
    }
    const signal = new AbortController().signal
    await expect(workspaceIo(signal).exec('ps boom', signal)).rejects.toThrow('boom')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'x', saved: 'x' })
  })

  it('does not sync over an open leave prompt', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'old' }), {
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'mine', saved: 'old' } },
      externalToken: 3,
    })
    const closing = useIde.getState().closeTab('a.js')
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js'])
    await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'disk')
    await syncWorkspaceFromDisk()
    expect(useIde.getState().diskPrompt).toBeNull()
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js'])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'mine', saved: 'old' })
    expect(useIde.getState().externalToken).toBe(3)
    useIde.getState().answerLeave('cancel')
    await closing
    expect(await workspace.read('a.js')).toBe('disk')
  })

  it('does not sync over a review sheet', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'old' }), {
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'old', saved: 'old' } },
    })
    useIde.setState({ review: { path: 'a.js', before: 'old', after: 'next', resolve: () => undefined } })
    await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'disk')
    await syncWorkspaceFromDisk()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'old', saved: 'old' })
    useIde.setState({ review: null })
  })

  it('does not sync while a save is writing', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0', 'b.js': 'b0' }), {
      tabs: ['a.js', 'b.js'],
      activePath: 'a.js',
      buffers: {
        'a.js': { content: 'a1', saved: 'a0' },
        'b.js': { content: 'b0', saved: 'b0' },
      },
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let started!: () => void
    const startedGate = new Promise<void>((resolve) => {
      started = resolve
    })
    workspace.write = async (path, content) => {
      started()
      await gate
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    const saving = useIde.getState().save()
    await startedGate
    await MemoryWorkspace.prototype.write.call(workspace, 'b.js', 'external')
    await syncWorkspaceFromDisk()
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b0', saved: 'b0' })
    release()
    await saving
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(await workspace.read('a.js')).toBe('a1')
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b0', saved: 'b0' })
  })

  it('does not save a stale clean buffer over a newer disk copy', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'old' }), {
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'old', saved: 'old' } },
    })
    await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'newer')
    await useIde.getState().save()
    expect(await workspace.read('a.js')).toBe('newer')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'newer', saved: 'newer' })
    expect(useIde.getState().status).toContain('没有用旧内容覆盖')
  })

  it('does not save a dirty buffer over a changed disk copy until the user keeps it and saves again', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'old' }), {
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'mine', saved: 'old' } },
    })
    await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'disk')
    const saving = useIde.getState().save()
    await vi.waitFor(() => expect(useIde.getState().diskPrompt?.paths).toEqual(['a.js']))
    expect(await workspace.read('a.js')).toBe('disk')
    useIde.getState().answerDisk('stay')
    await saving
    expect(await workspace.read('a.js')).toBe('disk')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'mine', saved: 'old' })
    await useIde.getState().save()
    expect(await workspace.read('a.js')).toBe('mine')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'mine', saved: 'mine' })
    expect(useIde.getState().status).toBe('已保存')
  })

  it('does not recreate a clean file that disappeared', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'old' }), {
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'old', saved: 'old' } },
    })
    await workspace.remove('a.js')
    await useIde.getState().save()
    await expect(workspace.read('a.js')).rejects.toThrow(/not found/)
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'old', saved: 'old' })
    expect(useIde.getState().status).toContain('没有用旧内容重新创建')
  })

  it('reloads a clean tab when the window becomes visible or focused', async () => {
    const browser = installBrowser()
    setWorkspace(new MemoryWorkspace({ 'src/duration.js': 'a0' }))
    useIde.setState({
      ready: true,
      tabs: ['src/duration.js'],
      activePath: 'src/duration.js',
      buffers: { 'src/duration.js': { content: 'a0', saved: 'a0' } },
      expanded: { '': true, src: true },
      entries: {},
      leavePrompt: null,
      projectPrompt: null,
      diskPrompt: null,
      review: null,
      pendingPs: null,
      status: '',
      externalToken: 3,
    })
    flushPersistedState()
    useIde.setState({ buffers: {}, tabs: [], activePath: null, entries: {}, ready: false })
    await useIde.getState().boot()
    const workspace = currentWorkspace() as MemoryWorkspace
    expect(useIde.getState().buffers['src/duration.js']).toEqual({ content: 'a0', saved: 'a0' })
    await workspace.write('src/duration.js', 'a1')
    browser.show()
    await vi.waitFor(() => expect(useIde.getState().buffers['src/duration.js']).toEqual({ content: 'a1', saved: 'a1' }))

    await workspace.write('src/duration.js', 'a2')
    browser.fire('focus')
    await vi.waitFor(() => expect(useIde.getState().buffers['src/duration.js']).toEqual({ content: 'a2', saved: 'a2' }))
  })
})
