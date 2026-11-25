import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_ROUNDS } from '../agent/loop'
import { emptyUsage } from '../agent/usage'
import { continueTurnVisible } from '../components/continue-turn'
import { retryRequestVisible } from '../components/retry-request'
import { sse, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { useIde } from './store'
import { defaultSettings } from './types'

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
    selection: null,
    settings: defaultSettings,
  })
  replaceWithSample()
  vi.unstubAllGlobals()
})

function quota(): Response {
  return new Response('{"error":{"message":"quota"}}', { status: 402, headers: { 'Content-Type': 'application/json' } })
}

function arm(id: string) {
  useIde.setState({
    running: false,
    activeSessionId: id,
    activePath: null,
    selection: null,
    settings: { ...defaultSettings, confirmTerminal: false, autoApply: true },
    buffers: { 'note.js': { content: 'draft', saved: 'disk' } },
    undo: [],
    sessions: [{
      id,
      title: '已有',
      messages: [prior],
      transcript: priorTranscript,
      updatedAt: 1,
      usage: { ...priorUsage },
    }],
  })
}

async function settle() {
  await vi.waitFor(() => expect(useIde.getState().running).toBe(false), { timeout: 10000 })
}

function spent(session: { usage?: { promptTokens: number; completionTokens: number } } | undefined): number {
  return (session?.usage?.promptTokens ?? 0) + (session?.usage?.completionTokens ?? 0)
}

function sentMessages(call: unknown[]): { role: string; content?: unknown; tool_calls?: unknown[] }[] {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content?: unknown; tool_calls?: unknown[] }[] }
  return body.messages
}

/** Tool calls until the round cap. The first call writes a file so a rerun is visible. */
function pausingFetch(nextScript?: (index: number) => string) {
  let n = 0
  const fetchMock = vi.fn().mockImplementation(async () => {
    const index = n
    n += 1
    const script = nextScript ? nextScript(index) : index === 0 ? 'write a.txt\nhi\n.' : 'pwd'
    return streamResponse(toolCallChunks(`c${index + 1}`, script))
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('continue a paused turn', () => {
  it('resumes the same turn for another full round cap, then undo includes the continued usage and edits', async () => {
    const workspace = new MemoryWorkspace({})
    let writes = 0
    const write = workspace.write.bind(workspace)
    workspace.write = async (path, content) => {
      writes += 1
      await write(path, content)
    }
    setWorkspace(workspace)
    const fetchMock = pausingFetch((index) => {
      if (index === 0) return 'write a.txt\nhi\n.'
      if (index === MAX_ROUNDS) return 'write b.txt\nyo\n.'
      return 'pwd'
    })
    const id = 's-continue'
    arm(id)

    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await settle()

    const paused = useIde.getState().sessions[0]
    const assistant = paused?.messages[2]
    expect(paused?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(assistant?.continuable).toBe(true)
    expect(assistant?.retryable).toBeUndefined()
    expect(assistant?.requestsSent).toBe(MAX_ROUNDS)
    expect(assistant?.promptMode).toBe('default')
    expect(assistant?.content).toContain('轮工具后暂停')
    expect(continueTurnVisible(false, paused?.messages ?? [], 2)).toBe(true)
    expect(continueTurnVisible(true, paused?.messages ?? [], 2)).toBe(false)
    expect(retryRequestVisible(false, paused?.messages ?? [], 2)).toBe(false)
    expect(paused?.transcript.at(-1)?.role).toBe('assistant')
    expect(writes).toBe(1)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    const checkpoint = useIde.getState().undo[0]
    expect(checkpoint?.messages).toEqual([prior])
    expect(checkpoint?.transcript).toEqual(priorTranscript)
    expect(checkpoint?.usage).toEqual(priorUsage)
    expect(checkpoint?.edits.map((edit) => edit.path)).toEqual(['a.txt'])
    const spentOnPause = spent(paused)
    expect(spentOnPause).toBeGreaterThan(priorUsage.promptTokens + priorUsage.completionTokens)
    const assistantId = assistant?.id
    const userId = paused?.messages[1]?.id
    useIde.setState((state) => ({
      buffers: { ...state.buffers, 'a.txt': { content: 'typed', saved: 'hi\n' } },
      tabs: ['a.txt'],
    }))

    expect(await useIde.getState().continueTurn()).toBe(true)
    await settle()

    const resumed = useIde.getState().sessions[0]
    expect(resumed?.messages.map((message) => message.id)).toEqual([prior.id, userId, assistantId])
    expect(resumed?.messages[2]?.continuable).toBe(true)
    expect(resumed?.messages[2]?.retryable).toBeUndefined()
    expect(resumed?.messages[2]?.requestsSent).toBe(MAX_ROUNDS * 2)
    expect(resumed?.messages[2]?.tools?.map((tool) => tool.id)).toEqual(Array.from({ length: MAX_ROUNDS * 2 }, (_, index) => `c${index + 1}`))
    expect(resumed?.transcript.filter((message) => message.role === 'user')).toHaveLength(2)
    expect(writes).toBe(2)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(await workspace.read('b.txt')).toBe('yo\n')
    expect(useIde.getState().buffers['a.txt']).toEqual({ content: 'typed', saved: 'hi\n' })
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    const continued = sentMessages(fetchMock.mock.calls[MAX_ROUNDS] ?? [])
    expect(continued.at(-1)?.role).toBe('tool')
    expect(continued.filter((message) => message.role === 'user')).toHaveLength(2)
    expect(continued.some((message) => message.role === 'assistant' && !message.tool_calls?.length)).toBe(false)
    expect(JSON.stringify(continued)).not.toContain('轮工具后暂停')
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ROUNDS * 2)
    const kept = useIde.getState().undo
    expect(kept).toHaveLength(1)
    expect(kept[0]?.messages).toEqual([prior])
    expect(kept[0]?.transcript).toEqual(priorTranscript)
    expect(kept[0]?.usage).toEqual(priorUsage)
    expect(kept[0]?.edits.map((edit) => edit.path)).toEqual(['a.txt', 'b.txt'])
    expect(spent(resumed)).toBeGreaterThan(spentOnPause)
    expect(continueTurnVisible(false, resumed?.messages ?? [], 2)).toBe(true)

    await useIde.getState().undoAgent()

    expect(useIde.getState().sessions[0]?.messages).toEqual([prior])
    expect(useIde.getState().sessions[0]?.transcript).toEqual(priorTranscript)
    expect(useIde.getState().sessions[0]?.usage).toEqual(priorUsage)
    await expect(workspace.read('a.txt')).rejects.toThrow()
    await expect(workspace.read('b.txt')).rejects.toThrow()
    expect(useIde.getState().buffers['a.txt']).toEqual({ content: 'typed', saved: 'hi\n' })
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    expect(useIde.getState().undo).toEqual([])
    expect(continueTurnVisible(false, useIde.getState().sessions[0]?.messages ?? [], 0)).toBe(false)
  }, 20000)

  it('keeps the pause note until the continued reply arrives and does not run finished tools again', async () => {
    const workspace = new MemoryWorkspace({})
    let writes = 0
    const write = workspace.write.bind(workspace)
    workspace.write = async (path, content) => {
      writes += 1
      await write(path, content)
    }
    setWorkspace(workspace)
    const fetchMock = pausingFetch()
    arm('s-note')
    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await settle()
    const assistantId = useIde.getState().sessions[0]?.messages[2]?.id
    const spentOnPause = spent(useIde.getState().sessions[0])
    expect(writes).toBe(1)
    let release: (response: Response) => void = () => undefined
    const gate = new Promise<Response>((resolve) => {
      release = resolve
    })
    fetchMock.mockImplementationOnce(() => gate)

    expect(await useIde.getState().continueTurn()).toBe(true)
    expect(useIde.getState().running).toBe(true)
    expect(await useIde.getState().continueTurn()).toBe(false)
    const during = useIde.getState().sessions[0]
    expect(during?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(during?.messages[2]?.id).toBe(assistantId)
    expect(during?.messages[2]?.content).toContain('轮工具后暂停')
    expect(continueTurnVisible(true, during?.messages ?? [], 2)).toBe(false)
    expect(writes).toBe(1)

    release(streamResponse(textChunks('做完了')))
    await settle()

    const done = useIde.getState().sessions[0]
    expect(done?.messages.map((message) => message.id)).toEqual([prior.id, done?.messages[1]?.id, assistantId])
    expect(done?.messages[2]?.content).toBe('做完了')
    expect(done?.messages[2]?.continuable).toBeUndefined()
    expect(done?.messages[2]?.retryable).toBeUndefined()
    expect(done?.transcript.filter((message) => message.role === 'user')).toHaveLength(2)
    expect(done?.transcript.at(-1)).toMatchObject({ role: 'assistant', content: '做完了' })
    expect(writes).toBe(1)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    expect(spent(done)).toBeGreaterThan(spentOnPause)
    expect(continueTurnVisible(false, done?.messages ?? [], 2)).toBe(false)
    expect(await useIde.getState().continueTurn()).toBe(false)
    expect(useIde.getState().undo).toHaveLength(1)
    expect(useIde.getState().undo[0]?.usage).toEqual(priorUsage)
  }, 20000)

  it('shows the budget message and sends nothing when another request would pass the cap', async () => {
    const fetchMock = pausingFetch()
    arm('s-cap')
    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await settle()
    const calls = fetchMock.mock.calls.length
    expect(calls).toBe(MAX_ROUNDS)
    useIde.getState().updateSettings({ maxRequests: MAX_ROUNDS })
    expect(await useIde.getState().continueTurn()).toBe(false)
    expect(fetchMock.mock.calls.length).toBe(calls)
    expect(useIde.getState().status).toContain('单轮请求已到上限')
    expect(useIde.getState().sessions[0]?.messages).toHaveLength(3)
    expect(useIde.getState().sessions[0]?.messages[2]?.continuable).toBe(true)
    expect(useIde.getState().undo).toHaveLength(1)
    expect(useIde.getState().undo[0]?.usage).toEqual(priorUsage)
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })

    useIde.getState().updateSettings({ maxRequests: 0 })
    fetchMock.mockResolvedValueOnce(streamResponse(textChunks('好')))
    expect(await useIde.getState().continueTurn()).toBe(true)
    await settle()
    expect(useIde.getState().sessions[0]?.messages[2]?.content).toBe('好')
    expect(useIde.getState().sessions[0]?.messages[2]?.continuable).toBeUndefined()
    expect(useIde.getState().sessions[0]?.messages).toHaveLength(3)
  }, 20000)

  it('blocks a continue that would pass the session token cap, and sends nothing', async () => {
    const fetchMock = pausingFetch()
    arm('s-tokens')
    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await settle()
    useIde.setState((state) => ({
      settings: { ...state.settings, maxSessionTokens: 40 },
      sessions: state.sessions.map((session) => ({ ...session, usage: { ...priorUsage, promptTokens: 40, completionTokens: 0 } })),
    }))
    const calls = fetchMock.mock.calls.length
    expect(await useIde.getState().continueTurn()).toBe(false)
    expect(fetchMock.mock.calls.length).toBe(calls)
    expect(useIde.getState().status).toContain('token')
    expect(useIde.getState().status).toContain('上限')
    expect(useIde.getState().sessions[0]?.messages[2]?.continuable).toBe(true)
    expect(useIde.getState().sessions[0]?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
  }, 20000)

  it('stops inside the continued turn once the carried request count reaches the cap', async () => {
    const fetchMock = pausingFetch()
    arm('s-carry')
    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await settle()
    useIde.getState().updateSettings({ maxRequests: MAX_ROUNDS + 1 })
    expect(await useIde.getState().continueTurn()).toBe(true)
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ROUNDS + 1)
    const assistant = useIde.getState().sessions[0]?.messages[2]
    expect(assistant?.continuable).toBe(true)
    expect(assistant?.retryable).toBeUndefined()
    expect(assistant?.requestsSent).toBe(MAX_ROUNDS + 1)
    expect(assistant?.content).toContain('单轮请求已到上限')
    expect(assistant?.content).not.toContain('轮工具后暂停')
    expect(useIde.getState().sessions[0]?.messages).toHaveLength(3)
    expect(continueTurnVisible(false, useIde.getState().sessions[0]?.messages ?? [], 2)).toBe(true)
    expect(await useIde.getState().continueTurn()).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ROUNDS + 1)
    expect(useIde.getState().status).toContain('单轮请求已到上限')
    expect(useIde.getState().sessions[0]?.messages).toHaveLength(3)
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
  }, 20000)

  it('still starts a new turn when the user types 继续', async () => {
    const fetchMock = pausingFetch()
    arm('s-type')
    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await settle()
    fetchMock.mockResolvedValueOnce(streamResponse(textChunks('接着')))
    const calls = fetchMock.mock.calls.length
    expect(await useIde.getState().send('继续', [])).toBe(true)
    await settle()
    const messages = useIde.getState().sessions[0]?.messages ?? []
    expect(messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant', 'user', 'assistant'])
    expect(messages[3]?.content).toBe('继续')
    expect(messages[4]?.content).toBe('接着')
    expect(messages[4]?.continuable).toBeUndefined()
    expect(continueTurnVisible(false, messages, 2)).toBe(false)
    expect(continueTurnVisible(false, messages, 4)).toBe(false)
    expect(fetchMock.mock.calls.length).toBe(calls + 1)
    const sent = sentMessages(fetchMock.mock.calls.at(-1) ?? [])
    expect(sent.at(-1)).toMatchObject({ role: 'user', content: '继续' })
    expect(JSON.stringify(sent)).toContain('轮工具后暂停')
    expect(await useIde.getState().continueTurn()).toBe(false)

    await useIde.getState().undoAgent()
    const restored = useIde.getState().sessions[0]?.messages ?? []
    expect(restored.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(restored[2]?.continuable).toBe(true)
    expect(continueTurnVisible(false, restored, 2)).toBe(true)
  }, 20000)

  it('does not offer 继续 when the turn finishes', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(streamResponse(textChunks('好'))))
    arm('s-done')
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    const messages = useIde.getState().sessions[0]?.messages ?? []
    expect(messages.at(-1)?.content).toBe('好')
    expect(messages.at(-1)?.continuable).toBeUndefined()
    expect(continueTurnVisible(false, messages, 2)).toBe(false)
    expect(await useIde.getState().continueTurn()).toBe(false)
  })

  it('keeps 重试请求 on a failed completion and does not show 继续', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(quota()))
    arm('s-fail')
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    const messages = useIde.getState().sessions[0]?.messages ?? []
    expect(messages.at(-1)?.retryable).toBe(true)
    expect(messages.at(-1)?.continuable).toBeUndefined()
    expect(retryRequestVisible(false, messages, 2)).toBe(true)
    expect(continueTurnVisible(false, messages, 2)).toBe(false)
    expect(await useIde.getState().continueTurn()).toBe(false)
  })

  it('resumes a mid-turn request cap on the same bubble after the cap is raised', async () => {
    const workspace = new MemoryWorkspace({})
    let writes = 0
    const write = workspace.write.bind(workspace)
    workspace.write = async (path, content) => {
      writes += 1
      await write(path, content)
    }
    setWorkspace(workspace)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'write a.txt\nhi\n.')))
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c2', 'write b.txt\nyo\n.')))
    vi.stubGlobal('fetch', fetchMock)
    const id = 's-budget-continue'
    arm(id)
    useIde.setState({ settings: { ...defaultSettings, maxRequests: 1, confirmTerminal: false, autoApply: true } })

    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await settle()

    const paused = useIde.getState().sessions[0]
    const assistant = paused?.messages[2]
    expect(paused?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(assistant?.continuable).toBe(true)
    expect(assistant?.retryable).toBeUndefined()
    expect(assistant?.requestsSent).toBe(1)
    expect(assistant?.promptMode).toBe('default')
    expect(assistant?.content).toContain('单轮请求已到上限 1 次')
    expect(assistant?.content).toContain('继续')
    expect(assistant?.content).not.toContain('自动')
    expect(continueTurnVisible(false, paused?.messages ?? [], 2)).toBe(true)
    expect(retryRequestVisible(false, paused?.messages ?? [], 2)).toBe(false)
    expect(paused?.transcript.at(-1)?.role).toBe('assistant')
    expect(writes).toBe(1)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    const assistantId = assistant?.id
    const userId = paused?.messages[1]?.id
    const calls = fetchMock.mock.calls.length
    expect(calls).toBe(1)

    expect(await useIde.getState().continueTurn()).toBe(false)
    expect(fetchMock.mock.calls.length).toBe(calls)
    expect(useIde.getState().status).toContain('单轮请求已到上限')
    expect(useIde.getState().status).toContain('不会自己再请求')
    expect(useIde.getState().sessions[0]?.messages).toHaveLength(3)
    expect(useIde.getState().sessions[0]?.messages[2]?.continuable).toBe(true)
    expect(useIde.getState().undo).toHaveLength(1)
    expect(useIde.getState().undo[0]?.usage).toEqual(priorUsage)
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    useIde.setState((state) => ({
      buffers: { ...state.buffers, 'a.txt': { content: 'typed', saved: 'hi\n' } },
      tabs: ['a.txt'],
    }))

    useIde.getState().updateSettings({ maxRequests: 2 })
    expect(await useIde.getState().continueTurn()).toBe(true)
    await settle()

    const resumed = useIde.getState().sessions[0]
    expect(resumed?.messages.map((message) => message.id)).toEqual([prior.id, userId, assistantId])
    expect(resumed?.messages[2]?.continuable).toBe(true)
    expect(resumed?.messages[2]?.retryable).toBeUndefined()
    expect(resumed?.messages[2]?.requestsSent).toBe(2)
    expect(resumed?.messages[2]?.content).toContain('单轮请求已到上限 2 次')
    expect(resumed?.messages[2]?.content).not.toContain('上限 1 次')
    expect(resumed?.messages[2]?.content.split('不会自己再请求').length - 1).toBe(1)
    expect(resumed?.messages[2]?.tools?.map((tool) => tool.id)).toEqual(['c1', 'c2'])
    expect(resumed?.transcript.filter((message) => message.role === 'user')).toHaveLength(2)
    expect(writes).toBe(2)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(await workspace.read('b.txt')).toBe('yo\n')
    expect(useIde.getState().buffers['a.txt']).toEqual({ content: 'typed', saved: 'hi\n' })
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    const continued = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(continued.at(-1)?.role).toBe('tool')
    expect(continued.filter((message) => message.role === 'user')).toHaveLength(2)
    expect(continued.some((message) => message.role === 'assistant' && !message.tool_calls?.length)).toBe(false)
    expect(JSON.stringify(continued)).not.toContain('不会自己再请求')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(await useIde.getState().continueTurn()).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(useIde.getState().status).toContain('单轮请求已到上限')
    const kept = useIde.getState().undo
    expect(kept).toHaveLength(1)
    expect(kept[0]?.messages).toEqual([prior])
    expect(kept[0]?.transcript).toEqual(priorTranscript)
    expect(kept[0]?.usage).toEqual(priorUsage)
    expect(kept[0]?.edits.map((edit) => edit.path)).toEqual(['a.txt', 'b.txt'])
    expect(spent(resumed)).toBeGreaterThan(spent(paused))

    await useIde.getState().undoAgent()

    expect(useIde.getState().sessions[0]?.messages).toEqual([prior])
    expect(useIde.getState().sessions[0]?.transcript).toEqual(priorTranscript)
    expect(useIde.getState().sessions[0]?.usage).toEqual(priorUsage)
    await expect(workspace.read('a.txt')).rejects.toThrow()
    await expect(workspace.read('b.txt')).rejects.toThrow()
    expect(useIde.getState().buffers['a.txt']).toEqual({ content: 'typed', saved: 'hi\n' })
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    expect(useIde.getState().undo).toEqual([])
    expect(continueTurnVisible(false, useIde.getState().sessions[0]?.messages ?? [], 0)).toBe(false)
  }, 20000)

  it('resumes a mid-turn token cap on the same bubble after the cap is raised', async () => {
    const workspace = new MemoryWorkspace({})
    let writes = 0
    const write = workspace.write.bind(workspace)
    workspace.write = async (path, content) => {
      writes += 1
      await write(path, content)
    }
    setWorkspace(workspace)
    const script = 'write a.txt\nhi\n.'
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse([
        sse({
          choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'ax', arguments: JSON.stringify({ script }) } }] } }],
          usage: { prompt_tokens: 100, completion_tokens: 80_000 },
        }),
        'data: [DONE]\n\n',
      ]))
      .mockResolvedValueOnce(streamResponse(textChunks('做完了')))
    vi.stubGlobal('fetch', fetchMock)
    arm('s-token-continue')
    useIde.setState({ settings: { ...defaultSettings, maxSessionTokens: 80_000, confirmTerminal: false, autoApply: true } })

    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await settle()

    const paused = useIde.getState().sessions[0]
    const assistant = paused?.messages[2]
    expect(assistant?.continuable).toBe(true)
    expect(assistant?.retryable).toBeUndefined()
    expect(assistant?.content).toContain('token')
    expect(assistant?.content).toContain('继续')
    expect(assistant?.content).not.toContain('自动')
    expect(continueTurnVisible(false, paused?.messages ?? [], 2)).toBe(true)
    expect(retryRequestVisible(false, paused?.messages ?? [], 2)).toBe(false)
    expect(writes).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })

    expect(await useIde.getState().continueTurn()).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(useIde.getState().status).toContain('token')
    expect(useIde.getState().status).toContain('上限')
    expect(useIde.getState().sessions[0]?.messages).toHaveLength(3)
    expect(useIde.getState().sessions[0]?.transcript.filter((message) => message.role === 'user')).toHaveLength(2)

    useIde.getState().updateSettings({ maxSessionTokens: 0 })
    expect(await useIde.getState().continueTurn()).toBe(true)
    await settle()

    const done = useIde.getState().sessions[0]
    expect(done?.messages.map((message) => message.id)).toEqual([prior.id, paused?.messages[1]?.id, assistant?.id])
    expect(done?.messages[2]?.content).toBe('做完了')
    expect(done?.messages[2]?.continuable).toBeUndefined()
    expect(done?.transcript.filter((message) => message.role === 'user')).toHaveLength(2)
    expect(writes).toBe(1)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    const sent = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(sent.at(-1)?.role).toBe('tool')
    expect(sent.filter((message) => message.role === 'user')).toHaveLength(2)
    expect(JSON.stringify(sent)).not.toContain('不会自己再请求')
    expect(spent(done)).toBeGreaterThan(spent(paused))
    expect(continueTurnVisible(false, done?.messages ?? [], 2)).toBe(false)
  }, 20000)

  it('still starts a new turn when the user types 继续 after a budget stop', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'pwd')))
      .mockResolvedValueOnce(streamResponse(textChunks('接着')))
    vi.stubGlobal('fetch', fetchMock)
    arm('s-budget-type')
    useIde.setState({ settings: { ...defaultSettings, maxRequests: 1, confirmTerminal: false, autoApply: true } })
    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await settle()
    expect(useIde.getState().sessions[0]?.messages[2]?.continuable).toBe(true)
    const calls = fetchMock.mock.calls.length
    expect(await useIde.getState().send('继续', [])).toBe(true)
    await settle()
    const messages = useIde.getState().sessions[0]?.messages ?? []
    expect(messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant', 'user', 'assistant'])
    expect(messages[3]?.content).toBe('继续')
    expect(messages[4]?.content).toBe('接着')
    expect(messages[4]?.continuable).toBeUndefined()
    expect(continueTurnVisible(false, messages, 2)).toBe(false)
    expect(continueTurnVisible(false, messages, 4)).toBe(false)
    expect(fetchMock.mock.calls.length).toBe(calls + 1)
    const sent = sentMessages(fetchMock.mock.calls.at(-1) ?? [])
    expect(sent.at(-1)).toMatchObject({ role: 'user', content: '继续' })
    expect(JSON.stringify(sent)).toContain('不会自己再请求')
    expect(await useIde.getState().continueTurn()).toBe(false)

    await useIde.getState().undoAgent()
    const restored = useIde.getState().sessions[0]?.messages ?? []
    expect(restored.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(restored[2]?.continuable).toBe(true)
    expect(continueTurnVisible(false, restored, 2)).toBe(true)
  }, 20000)

  it('does not offer 继续 when the turn is stopped', async () => {
    let hit: () => void = () => undefined
    const waiting = new Promise<void>((resolve) => {
      hit = resolve
    })
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      hit()
      const fail = () => reject(new DOMException('aborted', 'AbortError'))
      const signal = init?.signal
      if (!signal || signal.aborted) {
        fail()
        return
      }
      signal.addEventListener('abort', fail, { once: true })
    })))
    arm('s-abort')
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await waiting
    useIde.getState().stop()
    await settle()
    const messages = useIde.getState().sessions[0]?.messages ?? []
    expect(messages.at(-1)?.content).toContain('已停止')
    expect(messages.at(-1)?.continuable).toBeUndefined()
    expect(messages.at(-1)?.retryable).toBeUndefined()
    expect(continueTurnVisible(false, messages, 2)).toBe(false)
  })

  it('does nothing while a turn is running', async () => {
    useIde.setState({
      running: true,
      activeSessionId: 's',
      sessions: [{ id: 's', title: 't', messages: [{ id: 'a', role: 'assistant', content: 'x', continuable: true }], transcript: [], updatedAt: 1 }],
    })
    expect(await useIde.getState().continueTurn()).toBe(false)
  })
})
