import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkBudget } from '../agent/budget'
import { buildRequestPreview } from '../agent/preview'
import { userContent } from '../agent/prompt'
import { emptyUsage } from '../agent/usage'
import { sse, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { currentWorkspace, replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { flushPersistedState, useIde } from './store'
import { defaultSettings } from './types'
import { MEMORY_WORKSPACE_KEY, workspaceStorageKey, type TurnCheckpoint } from './turn-recovery'
import { emptyVerification } from './verification'

const prior = { id: 'm0', role: 'user' as const, content: 'earlier' }
const priorTranscript = [{ role: 'user' as const, content: 'earlier' }]
const priorUsage = { ...emptyUsage, promptTokens: 5, completionTokens: 1 }

afterEach(() => {
  useIde.getState().stop()
  useIde.setState({
    running: false,
    status: '',
    sessions: [],
    activeSessionId: '',
    undo: [],
    recoveryDraft: null,
    buffers: {},
    tabs: [],
    activePath: null,
    workspaceEpoch: 0,
    verification: emptyVerification(),
    settings: defaultSettings,
  })
  replaceWithSample()
  vi.unstubAllGlobals()
})

function session(id: string, messages = [prior], transcript = priorTranscript) {
  return {
    id,
    title: '已有',
    messages,
    transcript,
    updatedAt: 1,
    usage: { ...priorUsage },
  }
}

describe('turn recovery', () => {
  it('puts the conversation and agent files back, and keeps unsaved editor text', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'v0\n', 'b.js': 'b0\n', 'd.js': 'v0\n' })
    setWorkspace(workspace)
    const id = 's-main'
    useIde.setState({
      running: false,
      activeSessionId: id,
      workspaceEpoch: 3,
      settings: { ...defaultSettings, confirmTerminal: false },
      buffers: {
        'a.js': { content: 'v0\n', saved: 'v0\n' },
        'b.js': { content: 'dirty', saved: 'b0\n' },
        'd.js': { content: 'v0\n', saved: 'v0\n' },
      },
      tabs: ['a.js', 'b.js', 'd.js'],
      activePath: 'a.js',
      undo: [],
      recoveryDraft: null,
      sessions: [session(id), session('s-other', [{ id: 'o0', role: 'user', content: 'stay' }], [{ role: 'user', content: 'stay' }])],
    })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'write a.js\nv1\n.\nwrite d.js\nv1\n.\nwrite c.js\nnew\n.')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)

    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await vi.waitFor(() => expect(useIde.getState().running).toBe(false))

    expect(await workspace.read('a.js')).toBe('v1\n')
    expect(await workspace.read('d.js')).toBe('v1\n')
    expect(await workspace.read('c.js')).toBe('new\n')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'v1\n', saved: 'v1\n' })
    expect(useIde.getState().sessions[0]?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(useIde.getState().undo).toHaveLength(1)
    const spent = useIde.getState().sessions[0]?.usage

    useIde.getState().onUserEdit('a.js', 'typed')
    const epoch = useIde.getState().verification.editEpoch
    useIde.setState({
      verification: {
        ...emptyVerification(),
        editEpoch: epoch,
        lastTest: { command: 'npm test', code: 0, outputExcerpt: 'ok', at: 1, disposition: 'ran', fresh: true },
      },
    })

    await useIde.getState().undoAgent()

    expect(await workspace.read('a.js')).toBe('v0\n')
    expect(await workspace.read('d.js')).toBe('v0\n')
    await expect(workspace.read('c.js')).rejects.toThrow()
    expect(await workspace.read('b.js')).toBe('b0\n')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'typed', saved: 'v0\n' })
    expect(useIde.getState().buffers['d.js']).toEqual({ content: 'v0\n', saved: 'v0\n' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'dirty', saved: 'b0\n' })
    expect(useIde.getState().buffers['c.js']).toBeUndefined()
    expect(useIde.getState().sessions[0]?.messages).toEqual([prior])
    expect(useIde.getState().sessions[0]?.transcript).toEqual(priorTranscript)
    expect(useIde.getState().sessions[0]?.title).toBe('已有')
    expect(useIde.getState().sessions[1]?.messages.map((message) => message.content)).toEqual(['stay'])
    expect(useIde.getState().sessions[0]?.usage).toEqual(priorUsage)
    expect((spent?.promptTokens ?? 0) + (spent?.completionTokens ?? 0)).toBeGreaterThan(priorUsage.promptTokens + priorUsage.completionTokens)
    expect(useIde.getState().verification.lastTest?.fresh).toBe(false)
    expect(useIde.getState().verification.editEpoch).toBeGreaterThan(epoch)
    expect(useIde.getState().undo).toEqual([])
    expect(useIde.getState().recoveryDraft?.text).toBe('改一下')
    expect(useIde.getState().status).toContain('没保存的内容还在')
    expect(useIde.getState().status).toContain('a.js')
    expect(useIde.getState().status).toContain('估计 token 已从用量里拿掉')
    expect(useIde.getState().sessions[1]?.usage).toEqual(priorUsage)
  })

  it('drops a turn that did not touch files and leaves an unsaved buffer alone', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'v0\n' })
    setWorkspace(workspace)
    const id = 's-talk'
    useIde.setState({
      running: false,
      activeSessionId: id,
      workspaceEpoch: 1,
      settings: defaultSettings,
      buffers: { 'a.js': { content: 'dirty', saved: 'v0\n' } },
      tabs: ['a.js'],
      activePath: 'a.js',
      undo: [],
      sessions: [session(id)],
    })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(streamResponse(textChunks('好'))))
    expect(await useIde.getState().send('只说一句', [])).toBe(true)
    await vi.waitFor(() => expect(useIde.getState().running).toBe(false))
    expect(useIde.getState().undo[0]?.edits).toEqual([])
    await useIde.getState().undoAgent()
    expect(useIde.getState().sessions[0]?.messages).toEqual([prior])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'dirty', saved: 'v0\n' })
    expect(await workspace.read('a.js')).toBe('v0\n')
    expect(useIde.getState().status).toContain('这一轮的对话已经拿掉')
  })

  it('reports a shell command instead of pretending to undo it', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'v0\n' })
    setWorkspace(workspace)
    const id = 's-ps'
    useIde.setState({
      running: false,
      activeSessionId: id,
      workspaceEpoch: 1,
      settings: { ...defaultSettings, confirmTerminal: false },
      buffers: { 'a.js': { content: 'dirty', saved: 'v0\n' } },
      tabs: ['a.js'],
      undo: [],
      sessions: [session(id)],
    })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'ps echo hi')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    expect(await useIde.getState().send('跑一下', [])).toBe(true)
    await vi.waitFor(() => expect(useIde.getState().running).toBe(false))
    expect(useIde.getState().undo[0]?.shell).toBe(true)
    await useIde.getState().undoAgent()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'dirty', saved: 'v0\n' })
    expect(await workspace.read('a.js')).toBe('v0\n')
    expect(useIde.getState().status).toContain('终端命令改过的地方没有撤回')
  })

  it('does nothing while the agent is running', async () => {
    const id = 's-run'
    const checkpoint: TurnCheckpoint = {
      sessionId: id,
      workspaceEpoch: 0,
      messages: [prior],
      transcript: priorTranscript,
      prompt: '改',
      hadImages: false,
      shell: false,
      edits: [{ path: 'a.js', before: 'v0', after: 'v1' }],
      usage: { ...priorUsage },
    }
    useIde.setState({
      running: true,
      activeSessionId: id,
      undo: [checkpoint],
      sessions: [session(id, [prior, { id: 'm1', role: 'user', content: '改' }], priorTranscript)],
    })
    await useIde.getState().undoAgent()
    expect(useIde.getState().undo).toEqual([checkpoint])
    expect(useIde.getState().sessions[0]?.messages).toHaveLength(2)
    expect(useIde.getState().status).toContain('还在运行')
  })

  it('does not restore a file a later turn also changed, or a file from another project', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'v1', 'b.js': 'v1' })
    setWorkspace(workspace)
    const older: TurnCheckpoint = {
      sessionId: 's-old',
      workspaceEpoch: 4,
      messages: [prior],
      transcript: priorTranscript,
      prompt: '第一轮',
      hadImages: false,
      shell: false,
      edits: [{ path: 'a.js', before: 'v0', after: 'v1' }],
      usage: { ...priorUsage },
    }
    const newer: TurnCheckpoint = {
      sessionId: 's-new',
      workspaceEpoch: 4,
      messages: [],
      transcript: [],
      prompt: '第二轮',
      hadImages: false,
      shell: true,
      edits: [{ path: 'a.js', before: 'v1', after: 'v2' }],
      usage: { ...priorUsage },
    }
    useIde.setState({
      running: false,
      activeSessionId: 's-old',
      workspaceEpoch: 4,
      undo: [older, newer],
      buffers: {
        'a.js': { content: 'v1', saved: 'v1' },
        'b.js': { content: 'v1', saved: 'v1' },
      },
      tabs: ['a.js', 'b.js'],
      sessions: [
        session('s-old', [prior, { id: 'm1', role: 'user', content: '第一轮' }]),
        session('s-new', [{ id: 'n0', role: 'user', content: '第二轮' }]),
      ],
    })
    await useIde.getState().undoAgent()
    expect(await workspace.read('a.js')).toBe('v1')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'v1', saved: 'v1' })
    expect(useIde.getState().sessions[0]?.messages).toEqual([prior])
    expect(useIde.getState().sessions[1]?.messages.map((message) => message.content)).toEqual(['第二轮'])
    expect(useIde.getState().status).toContain('后来改过')
    expect(useIde.getState().undo.map((item) => item.sessionId)).toEqual(['s-new'])

    const switched: TurnCheckpoint = {
      sessionId: 's-new',
      workspaceEpoch: 1,
      messages: [],
      transcript: [],
      prompt: '旧项目',
      hadImages: false,
      shell: false,
      edits: [{ path: 'b.js', before: 'v0', after: 'v1' }],
      usage: { ...priorUsage },
    }
    useIde.setState({ activeSessionId: 's-new', workspaceEpoch: 4, undo: [switched] })
    await useIde.getState().undoAgent()
    expect(await workspace.read('b.js')).toBe('v1')
    expect(useIde.getState().status).toContain('项目已经换过')
  })

  it('restores usage so a cap exceeded only by the undone turn can send again', async () => {
    setWorkspace(new MemoryWorkspace({ 'a.js': 'v0\n' }))
    const id = 's-budget'
    const nextUser = userContent('再试一次', [])
    const preview = buildRequestPreview({
      transcript: priorTranscript,
      user: nextUser,
      model: defaultSettings.model,
      contextWindow: defaultSettings.contextWindow,
    })
    const cap = preview.estimatedTokens + 500
    const starting = { ...emptyUsage, promptTokens: 10, completionTokens: 0 }
    useIde.setState({
      running: false,
      activeSessionId: id,
      workspaceEpoch: 2,
      activePath: null,
      selection: null,
      settings: { ...defaultSettings, maxSessionTokens: cap },
      buffers: {},
      tabs: [],
      undo: [],
      sessions: [{
        id,
        title: '已有',
        messages: [prior],
        transcript: [...priorTranscript],
        updatedAt: 1,
        usage: { ...starting },
      }],
    })
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      sse({ choices: [{ delta: { content: '好' } }], usage: { prompt_tokens: 6000, completion_tokens: 100 } }),
      'data: [DONE]\n\n',
    ]))
    vi.stubGlobal('fetch', fetchMock)

    expect(await useIde.getState().send('花掉预算', [])).toBe(true)
    await vi.waitFor(() => expect(useIde.getState().running).toBe(false))
    const spent = useIde.getState().sessions[0]?.usage
    const spentTokens = (spent?.promptTokens ?? 0) + (spent?.completionTokens ?? 0)
    expect(checkBudget({ maxSessionTokens: cap, requestsSent: 0, sessionTokens: spentTokens, nextPromptTokens: preview.estimatedTokens }).ok).toBe(false)
    expect(await useIde.getState().send('再试一次', [])).toBe(false)
    expect(useIde.getState().status).toContain('没有发送')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(useIde.getState().undo[0]?.usage).toEqual(starting)

    await useIde.getState().undoAgent()
    const restored = useIde.getState().sessions[0]?.usage
    expect(restored).toEqual(starting)
    expect(checkBudget({
      maxSessionTokens: cap,
      requestsSent: 0,
      sessionTokens: (restored?.promptTokens ?? 0) + (restored?.completionTokens ?? 0),
      nextPromptTokens: preview.estimatedTokens,
    }).ok).toBe(true)
    expect(useIde.getState().status).toContain('估计 token 已从用量里拿掉')
    expect(useIde.getState().sessions[0]?.messages).toEqual([prior])
    expect(useIde.getState().recoveryDraft?.text).toBe('花掉预算')
    expect(await useIde.getState().send('再试一次', [])).toBe(true)
    await vi.waitFor(() => expect(useIde.getState().running).toBe(false))
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not restore files when the epoch matches but the folder does not', async () => {
    const workspace = new MemoryWorkspace({ 'b.js': 'v1' })
    setWorkspace(workspace)
    const id = 's-folder'
    useIde.setState({
      running: false,
      activeSessionId: id,
      workspaceEpoch: 4,
      undo: [{
        sessionId: id,
        workspaceEpoch: 4,
        workspaceKey: workspaceStorageKey('D:\\other'),
        messages: [prior],
        transcript: priorTranscript,
        prompt: '旧项目',
        hadImages: false,
        shell: false,
        edits: [{ path: 'b.js', before: 'v0', after: 'v1' }],
        usage: { ...priorUsage },
      }],
      buffers: { 'b.js': { content: 'v1', saved: 'v1' } },
      sessions: [session(id, [prior, { id: 'n0', role: 'user', content: '旧项目' }])],
    })
    await useIde.getState().undoAgent()
    expect(await workspace.read('b.js')).toBe('v1')
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'v1', saved: 'v1' })
    expect(useIde.getState().sessions[0]?.messages).toEqual([prior])
    expect(useIde.getState().sessions[0]?.usage).toEqual(priorUsage)
    expect(useIde.getState().status).toContain('项目已经换过')
  })
})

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
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })
  vi.stubGlobal('window', {
    setTimeout: (handler: () => void, timeout?: number) => setTimeout(handler, timeout),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })
  return jar
}

describe('undo survives a restart', () => {
  it('reloads the turn for the same workspace and restores files without sending', async () => {
    const jar = installBrowser()
    const image = 'data:image/png;base64,AAAA'
    setWorkspace(new MemoryWorkspace({ 'a.js': 'v1\n', 'b.js': 'b0\n' }))
    const id = 's-boot'
    const checkpoint: TurnCheckpoint = {
      sessionId: id,
      workspaceEpoch: 9,
      workspaceKey: MEMORY_WORKSPACE_KEY,
      messages: [prior],
      transcript: [{ role: 'user', content: [{ type: 'text', text: '看' }, { type: 'image_url', image_url: { url: image } }] }],
      prompt: '改一下',
      hadImages: false,
      shell: false,
      edits: [{ path: 'a.js', before: 'v0\n', after: 'v1\n' }],
      usage: { ...priorUsage },
    }
    useIde.setState({
      running: false,
      ready: true,
      activeSessionId: id,
      workspaceEpoch: 9,
      settings: { ...defaultSettings, folder: null, apiKey: 'sk-test-key' },
      buffers: {
        'a.js': { content: 'typed', saved: 'v1\n' },
        'b.js': { content: 'dirty', saved: 'b0\n' },
      },
      tabs: ['a.js', 'b.js'],
      activePath: 'a.js',
      undo: [checkpoint],
      recoveryDraft: { token: 4, text: '不要自己发送', images: true },
      sessions: [{
        id,
        title: '已有',
        messages: [prior, { id: 'm1', role: 'user', content: '改一下' }, { id: 'm2', role: 'assistant', content: '好' }],
        transcript: [...priorTranscript, { role: 'assistant', content: '好' }],
        updatedAt: 2,
        usage: { ...emptyUsage, promptTokens: 80, completionTokens: 40 },
      }],
    })
    flushPersistedState()
    const stored = jar.get('super-agent.v1') ?? ''
    expect(stored).not.toContain(image)
    expect(stored).not.toContain('recoveryDraft')
    expect(stored).not.toContain('不要自己发送')
    expect(stored).toContain('sk-test-key')

    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    useIde.setState({
      undo: [],
      buffers: {},
      tabs: [],
      activePath: null,
      sessions: [],
      workspaceEpoch: 0,
      ready: false,
      recoveryDraft: null,
      status: '',
    })
    await useIde.getState().boot()

    expect(useIde.getState().recoveryDraft).toBeNull()
    expect(useIde.getState().undo).toHaveLength(1)
    expect(useIde.getState().undo[0]?.workspaceEpoch).toBe(useIde.getState().workspaceEpoch)
    expect(useIde.getState().undo[0]?.workspaceKey).toBe(MEMORY_WORKSPACE_KEY)
    expect(useIde.getState().undo[0]?.usage).toEqual(priorUsage)
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'typed', saved: 'v1\n' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'dirty', saved: 'b0\n' })

    await useIde.getState().undoAgent()
    const workspace = currentWorkspace()
    expect(await workspace.read('a.js')).toBe('v0\n')
    expect(await workspace.read('b.js')).toBe('b0\n')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'typed', saved: 'v0\n' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'dirty', saved: 'b0\n' })
    expect(useIde.getState().sessions[0]?.messages).toEqual([prior])
    expect(useIde.getState().sessions[0]?.usage).toEqual(priorUsage)
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain('base64')
    expect(useIde.getState().recoveryDraft?.text).toBe('改一下')
    expect(useIde.getState().recoveryDraft?.images).toBe(false)
    expect(useIde.getState().status).toContain('没保存的内容还在')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reloads the conversation but skips file restore for a different folder', async () => {
    installBrowser()
    setWorkspace(new MemoryWorkspace({ 'a.js': 'v1\n' }))
    const id = 's-other-folder'
    useIde.setState({
      running: false,
      ready: true,
      activeSessionId: id,
      workspaceEpoch: 9,
      settings: { ...defaultSettings, folder: null },
      buffers: { 'a.js': { content: 'typed', saved: 'v1\n' } },
      tabs: ['a.js'],
      activePath: 'a.js',
      undo: [{
        sessionId: id,
        workspaceEpoch: 9,
        workspaceKey: workspaceStorageKey('C:\\Other\\Proj'),
        messages: [prior],
        transcript: priorTranscript,
        prompt: '别的文件夹',
        hadImages: true,
        shell: false,
        edits: [{ path: 'a.js', before: 'v0\n', after: 'v1\n' }],
        usage: { ...priorUsage },
      }],
      sessions: [{
        id,
        title: '已有',
        messages: [prior, { id: 'm1', role: 'user', content: '别的文件夹' }],
        transcript: priorTranscript,
        updatedAt: 2,
        usage: { ...emptyUsage, promptTokens: 80, completionTokens: 40 },
      }],
    })
    flushPersistedState()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    useIde.setState({
      undo: [],
      buffers: {},
      tabs: [],
      activePath: null,
      sessions: [],
      workspaceEpoch: 0,
      ready: false,
    })
    await useIde.getState().boot()

    expect(useIde.getState().undo[0]?.workspaceEpoch).toBe(9)
    expect(useIde.getState().workspaceEpoch).not.toBe(9)
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'typed', saved: 'v1\n' })
    await useIde.getState().undoAgent()
    expect(await currentWorkspace().read('a.js')).toBe('v1\n')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'typed', saved: 'v1\n' })
    expect(useIde.getState().sessions[0]?.messages).toEqual([prior])
    expect(useIde.getState().sessions[0]?.usage).toEqual(priorUsage)
    expect(useIde.getState().status).toContain('项目已经换过')
    expect(useIde.getState().status).toContain('附图没有放回')
    expect(useIde.getState().recoveryDraft?.text).toBe('别的文件夹')
    expect(useIde.getState().recoveryDraft?.images).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
