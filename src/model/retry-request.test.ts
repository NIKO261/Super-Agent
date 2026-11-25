import { afterEach, describe, expect, it, vi } from 'vitest'
import { retryRequestVisible } from '../components/retry-request'
import { unsavedNotice } from '../agent/unsaved'
import { emptyUsage } from '../agent/usage'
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
  await vi.waitFor(() => expect(useIde.getState().running).toBe(false))
}

function sentMessages(call: unknown[]): { role: string; content?: unknown }[] {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content?: unknown }[] }
  return body.messages
}

describe('retry a failed request', () => {
  it('resumes a mid-turn failure in place, then undo restores the pre-send turn', async () => {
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
      .mockResolvedValueOnce(quota())
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c2', 'write b.txt\nyo\n.')))
      .mockResolvedValueOnce(streamResponse([
        sse({ choices: [{ delta: { content: '好' } }], usage: { prompt_tokens: 30, completion_tokens: 4 } }),
        'data: [DONE]\n\n',
      ]))
    vi.stubGlobal('fetch', fetchMock)
    const id = 's-retry'
    arm(id)

    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await settle()

    const failed = useIde.getState().sessions[0]
    const assistant = failed?.messages[2]
    expect(failed?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(assistant?.retryable).toBe(true)
    expect(assistant?.requestsSent).toBe(2)
    expect(assistant?.content).toContain('402')
    expect(retryRequestVisible(false, failed?.messages ?? [], 2)).toBe(true)
    expect(retryRequestVisible(true, failed?.messages ?? [], 2)).toBe(false)
    expect(writes).toBe(1)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    const checkpoint = useIde.getState().undo[0]
    expect(checkpoint?.messages).toEqual([prior])
    expect(checkpoint?.transcript).toEqual(priorTranscript)
    expect(checkpoint?.usage).toEqual(priorUsage)
    expect(checkpoint?.edits.map((edit) => edit.path)).toEqual(['a.txt'])
    const spentOnFailure = (failed?.usage?.promptTokens ?? 0) + (failed?.usage?.completionTokens ?? 0)
    expect(spentOnFailure).toBeGreaterThan(priorUsage.promptTokens + priorUsage.completionTokens)
    const assistantId = assistant?.id
    useIde.setState((state) => ({
      buffers: { ...state.buffers, 'a.txt': { content: 'typed', saved: 'hi\n' } },
      tabs: ['a.txt'],
    }))

    expect(await useIde.getState().retryRequest()).toBe(true)
    await settle()

    const resumed = useIde.getState().sessions[0]
    expect(resumed?.messages.map((message) => message.id)).toEqual([prior.id, resumed?.messages[1]?.id, assistantId])
    expect(resumed?.messages[2]?.retryable).toBeUndefined()
    expect(resumed?.messages[2]?.content).toBe('好')
    expect(resumed?.messages[2]?.tools?.map((tool) => tool.id)).toEqual(['c1', 'c2'])
    expect(resumed?.transcript.filter((message) => message.role === 'user')).toHaveLength(2)
    expect(writes).toBe(2)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(await workspace.read('b.txt')).toBe('yo\n')
    expect(useIde.getState().buffers['a.txt']).toEqual({ content: 'typed', saved: 'hi\n' })
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    const retried = sentMessages(fetchMock.mock.calls[2] ?? [])
    expect(retried.map((message) => message.role)).toEqual(['system', 'system', 'system', 'user', 'user', 'assistant', 'tool'])
    expect(retried[1]?.content).toBe(unsavedNotice(['a.txt', 'note.js']))
    expect(String(retried[1]?.content)).not.toContain('typed')
    expect(String(retried[1]?.content)).not.toContain('draft')
    const kept = useIde.getState().undo
    expect(kept).toHaveLength(1)
    expect(kept[0]?.messages).toEqual([prior])
    expect(kept[0]?.transcript).toEqual(priorTranscript)
    expect(kept[0]?.usage).toEqual(priorUsage)
    expect(kept[0]?.edits.map((edit) => edit.path)).toEqual(['a.txt', 'b.txt'])
    const spentOnRetry = (resumed?.usage?.promptTokens ?? 0) + (resumed?.usage?.completionTokens ?? 0)
    expect(spentOnRetry).toBeGreaterThan(spentOnFailure)
    expect(retryRequestVisible(false, resumed?.messages ?? [], 2)).toBe(false)
    const calls = fetchMock.mock.calls.length
    expect(await useIde.getState().retryRequest()).toBe(false)
    expect(fetchMock.mock.calls.length).toBe(calls)

    await useIde.getState().undoAgent()

    expect(useIde.getState().sessions[0]?.messages).toEqual([prior])
    expect(useIde.getState().sessions[0]?.transcript).toEqual(priorTranscript)
    expect(useIde.getState().sessions[0]?.usage).toEqual(priorUsage)
    await expect(workspace.read('a.txt')).rejects.toThrow()
    await expect(workspace.read('b.txt')).rejects.toThrow()
    expect(useIde.getState().buffers['a.txt']).toEqual({ content: 'typed', saved: 'hi\n' })
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    expect(useIde.getState().undo).toEqual([])
    expect(retryRequestVisible(false, useIde.getState().sessions[0]?.messages ?? [], 0)).toBe(false)
  })

  it('retries the first completion in the same bubble and does not add a user message', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(quota())
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const id = 's-first'
    arm(id)
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    const assistantId = useIde.getState().sessions[0]?.messages[2]?.id
    expect(useIde.getState().sessions[0]?.messages[2]?.retryable).toBe(true)
    expect(useIde.getState().sessions[0]?.transcript.map((message) => message.role)).toEqual(['user', 'user'])

    expect(await useIde.getState().retryRequest()).toBe(true)
    await settle()

    const session = useIde.getState().sessions[0]
    expect(session?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(session?.messages[2]?.id).toBe(assistantId)
    expect(session?.messages[2]?.content).toBe('好')
    expect(session?.messages[2]?.retryable).toBeUndefined()
    expect(session?.transcript.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(sentMessages(fetchMock.mock.calls[1] ?? []).filter((message) => message.role === 'user')).toHaveLength(2)
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
    expect(useIde.getState().undo[0]?.usage).toEqual(priorUsage)
    expect((session?.usage?.promptTokens ?? 0) + (session?.usage?.completionTokens ?? 0)).toBeGreaterThan(priorUsage.promptTokens + priorUsage.completionTokens)

    await useIde.getState().undoAgent()
    expect(useIde.getState().sessions[0]?.messages).toEqual([prior])
    expect(useIde.getState().sessions[0]?.usage).toEqual(priorUsage)
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
  })

  it('keeps the same bubble retryable when that retry fails again', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(quota()))
    vi.stubGlobal('fetch', fetchMock)
    const id = 's-again'
    arm(id)
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    const assistantId = useIde.getState().sessions[0]?.messages[2]?.id
    const firstCount = useIde.getState().sessions[0]?.messages[2]?.requestsSent
    expect(await useIde.getState().retryRequest()).toBe(true)
    await settle()
    const session = useIde.getState().sessions[0]
    expect(session?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(session?.messages[2]?.id).toBe(assistantId)
    expect(session?.messages[2]?.retryable).toBe(true)
    expect(session?.messages[2]?.requestsSent).toBe((firstCount ?? 0) + 1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(useIde.getState().undo).toHaveLength(1)
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
  })

  it('stops a retry the same way as a turn, without a new user message', async () => {
    let hit: () => void = () => undefined
    const waiting = new Promise<void>((resolve) => {
      hit = resolve
    })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(quota())
      .mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
        hit()
        const fail = () => reject(new DOMException('aborted', 'AbortError'))
        const signal = init?.signal
        if (!signal || signal.aborted) {
          fail()
          return
        }
        signal.addEventListener('abort', fail, { once: true })
      }))
    vi.stubGlobal('fetch', fetchMock)
    const id = 's-abort'
    arm(id)
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    expect(await useIde.getState().retryRequest()).toBe(true)
    await waiting
    useIde.getState().stop()
    await settle()
    const session = useIde.getState().sessions[0]
    expect(session?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(session?.messages[2]?.content).toContain('已停止')
    expect(session?.messages[2]?.retryable).toBeUndefined()
    expect(useIde.getState().running).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
  })

  it('shows the budget message and sends nothing when the next retry would be blocked', async () => {
    const fetchMock = vi.fn().mockResolvedValue(quota())
    vi.stubGlobal('fetch', fetchMock)
    const id = 's-budget'
    arm(id)
    useIde.setState({ settings: { ...defaultSettings, maxRequests: 1, confirmTerminal: false } })
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    expect(useIde.getState().sessions[0]?.messages[2]?.requestsSent).toBe(1)
    const calls = fetchMock.mock.calls.length
    expect(await useIde.getState().retryRequest()).toBe(false)
    expect(fetchMock.mock.calls.length).toBe(calls)
    expect(useIde.getState().status).toContain('单轮请求已到上限')
    expect(useIde.getState().sessions[0]?.messages[2]?.retryable).toBe(true)
    expect(useIde.getState().sessions[0]?.transcript.map((message) => message.role)).toEqual(['user', 'user'])
    expect(useIde.getState().undo).toHaveLength(1)
    expect(useIde.getState().undo[0]?.usage).toEqual(priorUsage)

    useIde.getState().updateSettings({ maxRequests: 0 })
    fetchMock.mockResolvedValueOnce(streamResponse(textChunks('好')))
    expect(await useIde.getState().retryRequest()).toBe(true)
    await settle()
    expect(useIde.getState().sessions[0]?.messages[2]?.content).toBe('好')
    expect(useIde.getState().sessions[0]?.messages[2]?.retryable).toBeUndefined()
  })

  it('blocks a retry that would pass the session token cap, and sends nothing', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(quota())
    vi.stubGlobal('fetch', fetchMock)
    const id = 's-tokens'
    arm(id)
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    useIde.setState((state) => ({
      settings: { ...state.settings, maxSessionTokens: 40 },
      sessions: state.sessions.map((session) => ({ ...session, usage: { ...priorUsage, promptTokens: 40, completionTokens: 0 } })),
    }))
    const calls = fetchMock.mock.calls.length
    expect(await useIde.getState().retryRequest()).toBe(false)
    expect(fetchMock.mock.calls.length).toBe(calls)
    expect(useIde.getState().status).toContain('token')
    expect(useIde.getState().status).toContain('上限')
    expect(useIde.getState().sessions[0]?.messages[2]?.retryable).toBe(true)
    expect(useIde.getState().sessions[0]?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
  })

  it('hides the control after a newer send and brings it back only if that send is undone', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(quota())
      .mockResolvedValueOnce(streamResponse(textChunks('下一句好')))
    vi.stubGlobal('fetch', fetchMock)
    const id = 's-later'
    arm(id)
    expect(await useIde.getState().send('第一句', [])).toBe(true)
    await settle()
    expect(retryRequestVisible(false, useIde.getState().sessions[0]?.messages ?? [], 2)).toBe(true)
    expect(await useIde.getState().send('下一句', [])).toBe(true)
    await settle()
    const during = useIde.getState().sessions[0]?.messages ?? []
    expect(retryRequestVisible(false, during, 2)).toBe(false)
    expect(during.at(-1)?.retryable).toBeUndefined()
    const calls = fetchMock.mock.calls.length
    expect(await useIde.getState().retryRequest()).toBe(false)
    expect(fetchMock.mock.calls.length).toBe(calls)

    await useIde.getState().undoAgent()
    const restored = useIde.getState().sessions[0]?.messages ?? []
    expect(restored.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(restored[2]?.retryable).toBe(true)
    expect(retryRequestVisible(false, restored, 2)).toBe(true)
  })

  it('does nothing while a turn is running', async () => {
    useIde.setState({ running: true, activeSessionId: 's', sessions: [{ id: 's', title: 't', messages: [{ id: 'a', role: 'assistant', content: 'x', retryable: true }], transcript: [], updatedAt: 1 }] })
    expect(await useIde.getState().retryRequest()).toBe(false)
  })
})
