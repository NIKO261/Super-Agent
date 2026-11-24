import { afterEach, describe, expect, it, vi } from 'vitest'
import { runTurn } from '../agent/loop'
import { runAx } from '../ax/run'
import { streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { flushPersistedState, useIde, workspaceIo } from './store'
import { defaultSettings, type BufferState } from './types'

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

function arm(files: Record<string, string>, buffers: Record<string, BufferState>, autoApply = true) {
  installBrowser()
  const workspace = new MemoryWorkspace(files)
  setWorkspace(workspace)
  const tabs = Object.keys(buffers)
  useIde.setState({
    ready: true,
    running: false,
    tabs,
    activePath: tabs[0] ?? null,
    buffers,
    leavePrompt: null,
    projectPrompt: null,
    diskPrompt: null,
    review: null,
    pendingPs: null,
    status: '',
    expanded: { '': true },
    settings: { ...defaultSettings, autoApply },
  })
  return workspace
}

function io() {
  return workspaceIo(new AbortController().signal)
}

/** Resolves once the mutation finishes. A review or delete sheet leaves this pending. */
async function finished(pending: Promise<unknown>): Promise<'applied' | 'rejected'> {
  let outcome: 'applied' | 'rejected' | '' = ''
  pending.then(() => {
    outcome = 'applied'
  }, () => {
    outcome = 'rejected'
  })
  await vi.waitFor(() => expect(outcome).not.toBe(''))
  return outcome
}

afterEach(() => {
  const review = useIde.getState().review
  if (review) review.resolve(false)
  if (useIde.getState().leavePrompt) useIde.getState().answerLeave('cancel')
  if (useIde.getState().projectPrompt) useIde.getState().cancelProjectName()
  if (useIde.getState().diskPrompt) useIde.getState().answerDisk('stay')
  flushPersistedState()
  for (const id of timers) clearTimeout(id)
  timers.clear()
  vi.unstubAllGlobals()
  replaceWithSample()
  useIde.setState({
    ready: false,
    running: false,
    tabs: [],
    activePath: null,
    buffers: {},
    leavePrompt: null,
    projectPrompt: null,
    diskPrompt: null,
    review: null,
    pendingPs: null,
    status: '',
    settings: defaultSettings,
  })
})

describe('agent writes and a dirty buffer', () => {
  it('asks before replacing unsaved text even when auto-apply is on, and reject keeps both copies', async () => {
    const workspace = arm({ 'a.js': 'disk', 'b.js': 'b0' }, {
      'a.js': { content: 'draft', saved: 'disk' },
      'b.js': { content: 'b-draft', saved: 'b0' },
    })
    const epoch = useIde.getState().verification.editEpoch
    const pending = io().write('a.js', 'agent')
    await vi.waitFor(() => expect(useIde.getState().review?.path).toBe('a.js'))
    expect(useIde.getState().review).toMatchObject({ before: 'draft', after: 'agent' })
    expect(await io().read('a.js')).toBe('draft')
    useIde.getState().review?.resolve(false)
    await expect(pending).rejects.toThrow('rejected')
    expect(useIde.getState().review).toBeNull()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft', saved: 'disk' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b-draft', saved: 'b0' })
    expect(await workspace.read('a.js')).toBe('disk')
    expect(useIde.getState().verification.editEpoch).toBe(epoch)
  })

  it('applies a dirty write once the review is accepted', async () => {
    const workspace = arm({ 'a.js': 'disk' }, { 'a.js': { content: 'draft', saved: 'disk' } })
    const pending = io().write('a.js', 'agent')
    await vi.waitFor(() => expect(useIde.getState().review?.after).toBe('agent'))
    useIde.getState().review?.resolve(true)
    await pending
    expect(useIde.getState().review).toBeNull()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'agent', saved: 'agent' })
    expect(await workspace.read('a.js')).toBe('agent')
  })

  it('does not ask when the write is the unsaved text itself', async () => {
    const workspace = arm({ 'a.js': 'disk' }, { 'a.js': { content: 'draft', saved: 'disk' } })
    expect(await finished(io().write('a.js', 'draft'))).toBe('applied')
    expect(useIde.getState().review).toBeNull()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft', saved: 'draft' })
    expect(await workspace.read('a.js')).toBe('draft')
  })

  it('still auto-applies a clean buffer and a file that is not open', async () => {
    const workspace = arm({ 'a.js': 'disk', 'clean.js': 'clean' }, {
      'a.js': { content: 'draft', saved: 'disk' },
      'clean.js': { content: 'clean', saved: 'clean' },
    })
    expect(await finished(io().write('clean.js', 'next'))).toBe('applied')
    expect(useIde.getState().review).toBeNull()
    expect(useIde.getState().buffers['clean.js']).toEqual({ content: 'next', saved: 'next' })
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft', saved: 'disk' })
    expect(await finished(io().write('new.js', 'fresh'))).toBe('applied')
    expect(useIde.getState().review).toBeNull()
    expect(useIde.getState().buffers['new.js']).toBeUndefined()
    expect(await workspace.read('new.js')).toBe('fresh')
    expect(await workspace.read('a.js')).toBe('disk')
  })

  it('still reviews every differing write when auto-apply is off', async () => {
    const workspace = arm({ 'a.js': 'disk' }, { 'a.js': { content: 'disk', saved: 'disk' } }, false)
    const pending = io().write('a.js', 'agent')
    await vi.waitFor(() => expect(useIde.getState().review).toMatchObject({ before: 'disk', after: 'agent' }))
    useIde.getState().review?.resolve(false)
    await expect(pending).rejects.toThrow('rejected')
    expect(await workspace.read('a.js')).toBe('disk')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'disk', saved: 'disk' })

    const accepted = io().write('a.js', 'kept')
    await vi.waitFor(() => expect(useIde.getState().review?.after).toBe('kept'))
    useIde.getState().review?.resolve(true)
    await accepted
    expect(await workspace.read('a.js')).toBe('kept')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'kept', saved: 'kept' })
  })

  it('reviews a dirty buffer when auto-apply is off, and skips a write that matches it', async () => {
    const workspace = arm({ 'a.js': 'disk' }, { 'a.js': { content: 'draft', saved: 'disk' } }, false)
    expect(await finished(io().write('a.js', 'draft'))).toBe('applied')
    expect(useIde.getState().review).toBeNull()
    expect(await workspace.read('a.js')).toBe('draft')
    useIde.setState({ buffers: { 'a.js': { content: 'draft-2', saved: 'draft' } } })
    const pending = io().write('a.js', 'agent')
    await vi.waitFor(() => expect(useIde.getState().review).toMatchObject({ before: 'draft-2', after: 'agent' }))
    useIde.getState().review?.resolve(false)
    await expect(pending).rejects.toThrow('rejected')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft-2', saved: 'draft' })
    expect(await workspace.read('a.js')).toBe('draft')
  })

  it('stops a pending dirty write without touching the buffer', async () => {
    const workspace = arm({ 'a.js': 'disk' }, { 'a.js': { content: 'draft', saved: 'disk' } })
    const pending = io().write('a.js', 'agent')
    await vi.waitFor(() => expect(useIde.getState().review).not.toBeNull())
    useIde.getState().stop()
    await expect(pending).rejects.toThrow('rejected')
    expect(useIde.getState().review).toBeNull()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft', saved: 'disk' })
    expect(await workspace.read('a.js')).toBe('disk')
  })

  it('reports a rejected replace in the Ax result and does not run the rest of the script', async () => {
    const workspace = arm({ 'a.js': 'disk', 'b.js': 'stay' }, {
      'a.js': { content: 'draft', saved: 'disk' },
    })
    const pending = runAx(['write a.js', 'agent', '.', 'rm b.js'].join('\n'), io())
    await vi.waitFor(() => expect(useIde.getState().review?.before).toBe('draft'))
    expect(useIde.getState().review?.after).toBe('agent\n')
    useIde.getState().review?.resolve(false)
    const result = await pending
    expect(result.ok).toBe(false)
    expect(result.output).toBe('! rejected')
    expect(result.edits).toEqual([])
    expect(await workspace.read('a.js')).toBe('disk')
    expect(await workspace.read('b.js')).toBe('stay')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft', saved: 'disk' })
  })

  it('asks before rp or cp replaces unsaved text', async () => {
    const workspace = arm({ 'a.js': 'hello disk', 'from.js': 'from-disk', 'b.js': 'b0' }, {
      'a.js': { content: 'hello world', saved: 'hello disk' },
      'b.js': { content: 'keep-me', saved: 'b0' },
    })
    const replaced = runAx(['rp a.js', 'world', '~', 'there', '.'].join('\n'), io())
    await vi.waitFor(() => expect(useIde.getState().review?.path).toBe('a.js'))
    expect(useIde.getState().review).toMatchObject({ before: 'hello world', after: 'hello there' })
    useIde.getState().review?.resolve(false)
    expect((await replaced).output).toBe('! rejected')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'hello world', saved: 'hello disk' })
    expect(await workspace.read('a.js')).toBe('hello disk')

    const copied = runAx('cp from.js b.js', io())
    await vi.waitFor(() => expect(useIde.getState().review?.path).toBe('b.js'))
    expect(useIde.getState().review).toMatchObject({ before: 'keep-me', after: 'from-disk' })
    useIde.getState().review?.resolve(true)
    expect((await copied).ok).toBe(true)
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'from-disk', saved: 'from-disk' })
    expect(await workspace.read('b.js')).toBe('from-disk')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'hello world', saved: 'hello disk' })
  })

  it('puts the rejection in the tool result and lets the turn continue', async () => {
    const workspace = arm({ 'a.js': 'disk' }, { 'a.js': { content: 'draft', saved: 'disk' } })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'write a.js\nagent\n.')))
      .mockResolvedValueOnce(streamResponse(textChunks('继续')))
    vi.stubGlobal('fetch', fetchMock)
    const pending = runTurn({
      settings: defaultSettings,
      transcript: [],
      user: '改一下',
      signal: new AbortController().signal,
      io: io(),
      onUpdate: () => undefined,
    })
    await vi.waitFor(() => expect(useIde.getState().review?.path).toBe('a.js'))
    useIde.getState().review?.resolve(false)
    const result = await pending
    expect(result.tools[0]).toMatchObject({ status: 'error', output: '! rejected' })
    expect(result.content).toBe('继续')
    expect(result.stopped).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const second = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as { messages: { role: string; content: string }[] }
    expect(second.messages.find((message) => message.role === 'tool')?.content).toContain('! rejected')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft', saved: 'disk' })
    expect(await workspace.read('a.js')).toBe('disk')
  })
})

describe('agent delete and rename of a dirty buffer', () => {
  it('asks before deleting a dirty file, and cancel keeps the buffer and the disk copy', async () => {
    const workspace = arm({ 'a.js': 'disk', 'c.js': 'c0' }, {
      'a.js': { content: 'draft', saved: 'disk' },
      'c.js': { content: 'c0', saved: 'c0' },
    })
    const pending = io().remove('a.js')
    await vi.waitFor(() => expect(useIde.getState().leavePrompt?.reason).toBe('delete'))
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js'])
    expect(useIde.getState().review).toBeNull()
    useIde.getState().answerLeave('cancel')
    await expect(pending).rejects.toThrow('rejected')
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft', saved: 'disk' })
    expect(useIde.getState().tabs).toContain('a.js')
    expect(await workspace.read('a.js')).toBe('disk')
  })

  it('deletes a dirty file after the user discards it, and deletes a clean file with no sheet', async () => {
    const workspace = arm({ 'a.js': 'disk', 'c.js': 'c0' }, {
      'a.js': { content: 'draft', saved: 'disk' },
      'c.js': { content: 'c0', saved: 'c0' },
    })
    expect(await finished(io().remove('c.js'))).toBe('applied')
    expect(useIde.getState().leavePrompt).toBeNull()
    await expect(workspace.read('c.js')).rejects.toThrow()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft', saved: 'disk' })

    const pending = io().remove('a.js')
    await vi.waitFor(() => expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js']))
    useIde.getState().answerLeave('discard')
    await pending
    await expect(workspace.read('a.js')).rejects.toThrow()
    expect(useIde.getState().buffers['a.js']).toBeUndefined()
    expect(useIde.getState().tabs).not.toContain('a.js')
  })

  it('asks once for a dirty folder, and cancel deletes nothing inside it', async () => {
    const workspace = arm({
      'src/a.js': 'a0',
      'src/clean.js': 'c0',
      'other.js': 'o0',
    }, {
      'src/a.js': { content: 'a1', saved: 'a0' },
      'src/clean.js': { content: 'c0', saved: 'c0' },
      'other.js': { content: 'o1', saved: 'o0' },
    })
    const pending = io().remove('src')
    await vi.waitFor(() => expect(useIde.getState().leavePrompt?.reason).toBe('delete'))
    expect(useIde.getState().leavePrompt?.paths).toEqual(['src/a.js'])
    useIde.getState().answerLeave('cancel')
    await expect(pending).rejects.toThrow('rejected')
    expect(await workspace.read('src/a.js')).toBe('a0')
    expect(await workspace.read('src/clean.js')).toBe('c0')
    expect(useIde.getState().buffers['src/a.js']).toEqual({ content: 'a1', saved: 'a0' })
    expect(useIde.getState().buffers['other.js']).toEqual({ content: 'o1', saved: 'o0' })
  })

  it('deletes a dirty folder after discard and leaves files outside it', async () => {
    const workspace = arm({
      'src/a.js': 'a0',
      'src/clean.js': 'c0',
      'other.js': 'o0',
    }, {
      'src/a.js': { content: 'a1', saved: 'a0' },
      'src/clean.js': { content: 'c0', saved: 'c0' },
      'other.js': { content: 'o1', saved: 'o0' },
    })
    const pending = io().remove('src')
    await vi.waitFor(() => expect(useIde.getState().leavePrompt?.paths).toEqual(['src/a.js']))
    useIde.getState().answerLeave('discard')
    await pending
    await expect(workspace.read('src/a.js')).rejects.toThrow()
    await expect(workspace.read('src/clean.js')).rejects.toThrow()
    expect(useIde.getState().buffers['src/a.js']).toBeUndefined()
    expect(useIde.getState().buffers['src/clean.js']).toBeUndefined()
    expect(await workspace.read('other.js')).toBe('o0')
    expect(useIde.getState().buffers['other.js']).toEqual({ content: 'o1', saved: 'o0' })
  })

  it('stops a pending dirty delete without removing the file', async () => {
    const workspace = arm({ 'a.js': 'disk' }, { 'a.js': { content: 'draft', saved: 'disk' } })
    const pending = io().remove('a.js')
    await vi.waitFor(() => expect(useIde.getState().leavePrompt).not.toBeNull())
    useIde.getState().stop()
    await expect(pending).rejects.toThrow('rejected')
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(await workspace.read('a.js')).toBe('disk')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft', saved: 'disk' })
  })

  it('does not take over a leave sheet that is already open', async () => {
    const workspace = arm({ 'a.js': 'disk' }, { 'a.js': { content: 'draft', saved: 'disk' } })
    let answered = false
    useIde.setState({
      leavePrompt: { paths: ['a.js'], reason: 'tab', resolve: () => { answered = true } },
    })
    await expect(io().remove('a.js')).rejects.toThrow('rejected')
    expect(answered).toBe(false)
    expect(useIde.getState().leavePrompt?.reason).toBe('tab')
    expect(await workspace.read('a.js')).toBe('disk')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft', saved: 'disk' })
  })

  it('moves a dirty file onto a free name and keeps the unsaved text', async () => {
    const workspace = arm({ 'src/a.js': 'saved', 'keep.js': 'stay' }, {
      'src/a.js': { content: 'draft', saved: 'saved' },
      'keep.js': { content: 'stay', saved: 'stay' },
    })
    expect(await finished(io().rename('src', 'lib'))).toBe('applied')
    expect(useIde.getState().review).toBeNull()
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().buffers['lib/a.js']).toEqual({ content: 'draft', saved: 'saved' })
    expect(useIde.getState().buffers['src/a.js']).toBeUndefined()
    expect(useIde.getState().tabs).toEqual(['lib/a.js', 'keep.js'])
    expect(await workspace.read('lib/a.js')).toBe('saved')
    await expect(workspace.read('src/a.js')).rejects.toThrow()
    expect(useIde.getState().buffers['keep.js']).toEqual({ content: 'stay', saved: 'stay' })
  })

  it('asks before a rename replaces a dirty destination that is not on disk', async () => {
    const workspace = arm({ 'a.js': 'a-disk' }, {
      'a.js': { content: 'from-editor', saved: 'a-disk' },
      'b.js': { content: 'dest-editor', saved: 'gone' },
    })
    const pending = io().rename('a.js', 'b.js')
    await vi.waitFor(() => expect(useIde.getState().review?.path).toBe('b.js'))
    expect(useIde.getState().review).toMatchObject({ before: 'dest-editor', after: 'from-editor' })
    useIde.getState().review?.resolve(false)
    await expect(pending).rejects.toThrow('rejected')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'from-editor', saved: 'a-disk' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'dest-editor', saved: 'gone' })
    expect(await workspace.read('a.js')).toBe('a-disk')
    await expect(workspace.read('b.js')).rejects.toThrow()
  })

  it('keeps the moved unsaved text when a dirty destination is accepted', async () => {
    const workspace = arm({ 'a.js': 'a-disk' }, {
      'a.js': { content: 'from-editor', saved: 'a-disk' },
      'b.js': { content: 'dest-editor', saved: 'gone' },
    })
    const pending = io().rename('a.js', 'b.js')
    await vi.waitFor(() => expect(useIde.getState().review?.path).toBe('b.js'))
    useIde.getState().review?.resolve(true)
    await pending
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'from-editor', saved: 'a-disk' })
    expect(useIde.getState().buffers['a.js']).toBeUndefined()
    expect(useIde.getState().tabs).toEqual(['b.js'])
    expect(await workspace.read('b.js')).toBe('a-disk')
    await expect(workspace.read('a.js')).rejects.toThrow()
  })

  it('does not ask or touch buffers when the destination file already exists', async () => {
    const workspace = arm({ 'a.js': 'A', 'b.js': 'B' }, {
      'a.js': { content: 'draft', saved: 'A' },
      'b.js': { content: 'other', saved: 'B' },
    })
    const pending = io().rename('a.js', 'b.js')
    let message = ''
    pending.catch((error: unknown) => {
      message = error instanceof Error ? error.message : ''
    })
    await vi.waitFor(() => expect(message).toBe('exists'))
    expect(useIde.getState().review).toBeNull()
    expect(useIde.getState().leavePrompt).toBeNull()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'draft', saved: 'A' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'other', saved: 'B' })
    expect(await workspace.read('a.js')).toBe('A')
    expect(await workspace.read('b.js')).toBe('B')
  })
})
