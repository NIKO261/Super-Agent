import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyUsage } from '../agent/usage'
import { streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { useIde } from './store'
import { defaultSettings } from './types'
import type { TurnCheckpoint } from './turn-recovery'
import { emptyVerification } from './verification'

const prior = { id: 'm0', role: 'user' as const, content: 'earlier' }
const priorTranscript = [{ role: 'user' as const, content: 'earlier' }]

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
    usage: { ...emptyUsage, promptTokens: 5, completionTokens: 1 },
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
    expect(useIde.getState().sessions[0]?.usage).toEqual(spent)
    expect(useIde.getState().verification.lastTest?.fresh).toBe(false)
    expect(useIde.getState().verification.editEpoch).toBeGreaterThan(epoch)
    expect(useIde.getState().undo).toEqual([])
    expect(useIde.getState().recoveryDraft?.text).toBe('改一下')
    expect(useIde.getState().status).toContain('没保存的内容还在')
    expect(useIde.getState().status).toContain('a.js')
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
    }
    useIde.setState({ activeSessionId: 's-new', workspaceEpoch: 4, undo: [switched] })
    await useIde.getState().undoAgent()
    expect(await workspace.read('b.js')).toBe('v1')
    expect(useIde.getState().status).toContain('项目已经换过')
  })
})
