import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ioFor, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { resumeTurn, runTurn } from './loop'
import { retryPolicy, type Settings } from './openai'
import { systemPrompt } from './prompt'

const settings: Settings = { baseUrl: 'http://model.test/v1', model: 'test', apiKey: '' }

beforeEach(() => {
  retryPolicy.baseMs = 1
})
afterEach(() => {
  vi.unstubAllGlobals()
  retryPolicy.baseMs = 700
})

function quota(): Response {
  return new Response('{"error":{"message":"quota"}}', { status: 402, headers: { 'Content-Type': 'application/json' } })
}

function sentMessages(call: unknown[]): { role: string; content?: unknown }[] {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content?: unknown }[] }
  return body.messages
}

describe('resume a failed completion', () => {
  it('counts the failed call, then resumes without running the finished tool again', async () => {
    const workspace = new MemoryWorkspace({})
    let writes = 0
    const write = workspace.write.bind(workspace)
    workspace.write = async (path, content) => {
      writes += 1
      await write(path, content)
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'write a.txt\nhi\n.')))
      .mockResolvedValueOnce(quota())
    vi.stubGlobal('fetch', fetchMock)
    const failed = await runTurn({
      settings,
      transcript: [],
      user: 'go',
      signal: new AbortController().signal,
      io: ioFor(workspace),
      onUpdate: () => undefined,
    })
    expect(failed.error).toBeDefined()
    expect(failed.requestsSent).toBe(2)
    expect(failed.edits.map((edit) => edit.path)).toEqual(['a.txt'])
    expect(writes).toBe(1)
    expect(failed.transcript.filter((message) => message.role === 'user')).toHaveLength(1)
    const usersBefore = failed.transcript.filter((message) => message.role === 'user').length

    fetchMock.mockResolvedValueOnce(streamResponse(textChunks('好')))
    const resumed = await resumeTurn({
      settings,
      transcript: failed.transcript,
      mode: 'default',
      requestsSent: failed.requestsSent,
      tools: failed.tools,
      content: failed.content,
      signal: new AbortController().signal,
      io: ioFor(workspace),
      onUpdate: () => undefined,
    })
    expect(resumed.error).toBeUndefined()
    expect(resumed.stopped).toBeUndefined()
    expect(resumed.content).toBe('好')
    expect(resumed.edits).toEqual([])
    expect(writes).toBe(1)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(resumed.transcript.filter((message) => message.role === 'user')).toHaveLength(usersBefore)
    expect(resumed.tools).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const retryBody = sentMessages(fetchMock.mock.calls[2] ?? [])
    expect(retryBody.map((message) => message.role)).toEqual(['system', 'system', 'user', 'assistant', 'tool'])
    expect(retryBody.filter((message) => message.role === 'user')).toHaveLength(1)
  })

  it('retries the first completion without a second user message or a second assistant bubble', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(quota()).mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const failed = await runTurn({
      settings,
      transcript: [{ role: 'user', content: 'earlier' }],
      user: 'go',
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(failed.requestsSent).toBe(1)
    expect(failed.tools).toEqual([])
    expect(failed.transcript.map((message) => message.role)).toEqual(['user', 'user'])
    const resumed = await resumeTurn({
      settings,
      transcript: failed.transcript,
      mode: 'default',
      requestsSent: failed.requestsSent,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(resumed.content).toBe('好')
    expect(resumed.transcript.map((message) => message.role)).toEqual(['user', 'user', 'assistant'])
    expect(resumed.transcript.filter((message) => message.role === 'user').map((message) => message.content)).toEqual(['earlier', 'go'])
    const retryBody = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(retryBody.filter((message) => message.role === 'user')).toHaveLength(2)
    expect(retryBody.filter((message) => message.role === 'assistant')).toHaveLength(0)
  })

  it('stops a resume when the user aborts, and does not send another request', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      controller.abort()
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      throw new Error('expected abort')
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings,
      transcript: [{ role: 'user', content: 'go' }],
      mode: 'default',
      requestsSent: 1,
      signal: controller.signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(result.stopped).toBe('aborted')
    expect(result.error).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.transcript.map((message) => message.role)).toEqual(['user'])
  })

  it('blocks the retry when this turn has used its request allowance', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings: { ...settings, maxRequests: 2 },
      transcript: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ax', arguments: '{"script":"pwd"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '/repo' },
      ],
      mode: 'default',
      requestsSent: 2,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.stopped).toBe('budget')
    expect(result.error).toBeUndefined()
    expect(result.content).toContain('单轮请求已到上限')
    expect(result.requestsSent).toBe(2)
  })

  it('does not send again after the resumed completion succeeds', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings,
      transcript: [{ role: 'user', content: 'go' }],
      mode: 'default',
      requestsSent: 1,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(result.content).toBe('好')
    expect(result.error).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('still lets chat retry a transient 500 inside that one resume', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"error":{"message":"down"}}', { status: 500 }))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings,
      transcript: [{ role: 'user', content: 'go' }],
      mode: 'default',
      requestsSent: 1,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(result.content).toBe('好')
    expect(result.requestsSent).toBe(2)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('still tells the model when earlier turns were omitted, and does not store that notice', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings: { ...settings, contextWindow: 4096 },
      transcript: [
        { role: 'user', content: '旧'.repeat(8000) },
        { role: 'assistant', content: '以前' },
        { role: 'user', content: '现在' },
      ],
      mode: 'default',
      requestsSent: 1,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    const body = sentMessages(fetchMock.mock.calls[0] ?? [])
    expect(body[0]?.content).toBe(systemPrompt())
    expect(body[1]).toMatchObject({ role: 'system' })
    expect(String(body[1]?.content)).toContain('Earlier conversation was omitted to fit the context window')
    expect(JSON.stringify(result.transcript)).not.toContain('Earlier conversation was omitted')
    expect(result.transcript.filter((message) => message.role === 'user')).toHaveLength(2)
  })

  it('runs a new tool from the resumed completion once', async () => {
    const workspace = new MemoryWorkspace({ 'a.txt': 'hi\n' })
    let writes = 0
    const write = workspace.write.bind(workspace)
    workspace.write = async (path, content) => {
      writes += 1
      await write(path, content)
    }
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c2', 'write b.txt\nyo\n.')))
      .mockResolvedValueOnce(streamResponse(textChunks('好'))))
    const result = await resumeTurn({
      settings,
      transcript: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ax', arguments: '{"script":"write a.txt\\nhi\\n."}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'ok write a.txt' },
      ],
      tools: [{ id: 'c1', script: 'write a.txt\nhi\n.', output: 'ok write a.txt', status: 'ok' }],
      mode: 'default',
      requestsSent: 2,
      signal: new AbortController().signal,
      io: ioFor(workspace),
      onUpdate: () => undefined,
    })
    expect(writes).toBe(1)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(await workspace.read('b.txt')).toBe('yo\n')
    expect(result.edits.map((edit) => edit.path)).toEqual(['b.txt'])
    expect(result.tools.map((tool) => tool.id)).toEqual(['c1', 'c2'])
    expect(result.content).toBe('好')
  })
})
