import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ioFor, sse, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { resumeTurn, runTurn, stripPauseNote, transcriptBeforePause } from './loop'
import { ModelError, retryPolicy, type Settings } from './openai'
import { buildRequestPreview } from './preview'
import { estimateMessages, formatTokens, type TokenUsage } from './usage'

const settings: Settings = { baseUrl: 'http://model.test/v1', model: 'test', apiKey: '' }

beforeEach(() => {
  retryPolicy.baseMs = 1
})
afterEach(() => {
  vi.unstubAllGlobals()
  retryPolicy.baseMs = 700
})

describe('budget gate in the agent loop', () => {
  it('does not call the model when the session is already at the token budget', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: { ...settings, maxSessionTokens: 100 },
      transcript: [],
      user: 'go',
      sessionTokens: 100,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.stopped).toBe('budget')
    expect(result.error).toBeUndefined()
    expect(result.content).toContain('暂停')
    expect(result.content).toContain('继续')
    expect(result.content).toContain('不会自己再请求')
    expect(result.content).not.toContain('自动')
    expect(result.transcript.at(-1)?.role).toBe('assistant')
  })

  it('allows a turn under the limit and treats 0 as unlimited', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: { ...settings, maxRequests: 0, maxSessionTokens: 0 },
      transcript: [],
      user: 'go',
      sessionTokens: 50_000,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.stopped).toBeUndefined()
    expect(result.content).toBe('好')
  })

  it('stops before the next round, and keeps edits already written', async () => {
    const workspace = new MemoryWorkspace({})
    const contextWindow = 32_768
    const noticed = buildRequestPreview({
      transcript: [],
      user: 'go',
      model: 'test',
      contextWindow,
      maxRequests: 1,
      maxSessionTokens: 1_000_000,
      requestsSent: 0,
      sessionTokens: 0,
    })
    const tokenCap = noticed.estimatedTokens + 20_000
    const script = 'write a.txt\nhi\n.'
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      sse({
        choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'ax', arguments: JSON.stringify({ script }) } }] } }],
        usage: { prompt_tokens: noticed.estimatedTokens, completion_tokens: 400 },
      }),
      'data: [DONE]\n\n',
    ]))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: { ...settings, maxRequests: 1, maxSessionTokens: tokenCap, contextWindow },
      transcript: [],
      user: 'go',
      sessionTokens: 0,
      signal: new AbortController().signal,
      io: ioFor(workspace),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.stopped).toBe('budget')
    expect(result.edits.map((edit) => edit.path)).toEqual(['a.txt'])
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(result.content).toContain('暂停')
    expect(result.content).toContain('上限')
    expect(result.content).toContain('继续')
    expect(result.content).toContain('不会自己再请求')
    expect(result.content).not.toContain('自动')
    const continued = transcriptBeforePause(result.transcript)
    expect(continued.at(-1)?.role).toBe('tool')
    expect(JSON.stringify(continued)).not.toContain('不会自己再请求')
    expect(stripPauseNote(result.content)).not.toContain('单轮请求已到上限')
    expect(stripPauseNote(result.content)).not.toContain('不会自己再请求')
  })

  it('tells each completion what remains and does not store the notice', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'pwd')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: { ...settings, maxRequests: 5 },
      transcript: [],
      user: 'go',
      sessionTokens: 0,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const first = noticeOf(fetchMock.mock.calls[0] ?? [])
    const second = noticeOf(fetchMock.mock.calls[1] ?? [])
    expect(first).toContain('This is request 1 of 5, so 4 further completions may follow.')
    expect(first).not.toContain('Finish in this reply')
    expect(second).toContain('This is request 2 of 5, so 3 further completions may follow.')
    expect(JSON.stringify(result.transcript)).not.toContain('Current budget')
    expect(result.content).toBe('好')
    expect(result.requestsSent).toBe(2)
  })

  it('counts a failed attempt, and a resume uses the requests already sent', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":{"message":"quota"}}', { status: 402, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const failed = await runTurn({
      settings: { ...settings, maxRequests: 4, maxSessionTokens: 80_000 },
      transcript: [],
      user: 'go',
      sessionTokens: 300,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(failed.requestsSent).toBe(1)
    expect(noticeOf(fetchMock.mock.calls[0] ?? [])).toContain('This is request 1 of 4, so 3 further completions may follow.')
    const resumed = await resumeTurn({
      settings: { ...settings, maxRequests: 4, maxSessionTokens: 80_000 },
      transcript: failed.transcript,
      mode: 'default',
      requestsSent: failed.requestsSent,
      sessionTokens: 1_500,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    const messages = sentMessages(fetchMock.mock.calls[1] ?? [])
    const notice = noticeOf(fetchMock.mock.calls[1] ?? [])
    expect(notice).toContain('This is request 2 of 4, so 2 further completions may follow.')
    expect(notice).toContain(`Session tokens already used are about ${formatTokens(1_500)} (estimate).`)
    expect(notice).toContain(`This prompt is about ${formatTokens(estimateMessages(messages))} (estimate, including this notice).`)
    expect(resumed.content).toBe('好')
    expect(JSON.stringify(resumed.transcript)).not.toContain('Current budget')
  })

  it('does not send a cap that only the notice would meet', async () => {
    const bare = buildRequestPreview({ transcript: [], user: 'go', model: 'test', contextWindow: 32_768 })
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const blocked = await runTurn({
      settings: { ...settings, maxSessionTokens: bare.estimatedTokens + 1 },
      transcript: [],
      user: 'go',
      sessionTokens: 0,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(blocked.stopped).toBe('budget')
    expect(blocked.content).toContain('暂停')
    expect(JSON.stringify(blocked.transcript)).not.toContain('Current budget')

    const cap = 80_000
    const preview = buildRequestPreview({
      transcript: [],
      user: 'go',
      model: 'test',
      contextWindow: 32_768,
      maxSessionTokens: cap,
      requestsSent: 0,
      sessionTokens: 0,
    })
    expect(preview.estimatedTokens).toBeGreaterThan(bare.estimatedTokens)
    expect(preview.estimatedTokens).toBeLessThan(cap)
    const allowed = await runTurn({
      settings: { ...settings, maxSessionTokens: cap },
      transcript: [],
      user: 'go',
      sessionTokens: 0,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(allowed.stopped).toBeUndefined()
    const sent = sentMessages(fetchMock.mock.calls[0] ?? [])
    expect(estimateMessages(sent)).toBe(preview.estimatedTokens)
    expect(noticeOf(fetchMock.mock.calls[0] ?? [])).toContain(`This prompt is about ${formatTokens(preview.estimatedTokens)} (estimate, including this notice).`)
  })

  it('settles provider usage on a final non-overflow failure, and a later resume uses that total', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: { message: 'quota' },
      usage: { prompt_tokens: 400, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 3 } },
    }), { status: 402, headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', fetchMock)
    const settled: { usage: TokenUsage; seconds: number }[] = []
    const failed = await runTurn({
      settings: { ...settings, maxRequests: 4, maxSessionTokens: 80_000 },
      transcript: [],
      user: 'go',
      sessionTokens: 0,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: (update) => {
        if (update.settled) settled.push(update.settled)
      },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(failed.requestsSent).toBe(1)
    expect(failed.error).toBeInstanceOf(ModelError)
    expect((failed.error as ModelError).status).toBe(402)
    expect(failed.stopped).toBeUndefined()
    expect(failed.transcript.at(-1)).toMatchObject({ role: 'user', content: 'go' })
    expect(settled).toHaveLength(1)
    expect(settled[0]?.usage).toEqual({ promptTokens: 400, completionTokens: 20, cachedTokens: 3, cacheKnown: true, estimated: false })
    expect(settled[0]?.seconds).toBeGreaterThan(0)

    const spent = 420
    const blocked = await resumeTurn({
      settings: { ...settings, maxRequests: 4, maxSessionTokens: spent },
      transcript: failed.transcript,
      mode: 'default',
      requestsSent: failed.requestsSent,
      sessionTokens: spent,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(blocked.stopped).toBe('budget')
    expect(blocked.error).toBeUndefined()
    expect(blocked.requestsSent).toBe(1)
    expect(blocked.content).toContain(`本会话估计 token 已到上限 ${formatTokens(spent)}`)
    expect(blocked.content).toContain('暂停')
    expect(blocked.content).toContain('继续')

    fetchMock.mockResolvedValueOnce(streamResponse(textChunks('好')))
    const resumed = await resumeTurn({
      settings: { ...settings, maxRequests: 4, maxSessionTokens: 80_000 },
      transcript: failed.transcript,
      mode: 'default',
      requestsSent: failed.requestsSent,
      sessionTokens: spent,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(resumed.content).toBe('好')
    expect(resumed.stopped).toBeUndefined()
    expect(resumed.requestsSent).toBe(2)
    const notice = noticeOf(fetchMock.mock.calls[1] ?? [])
    expect(notice).toContain('This is request 2 of 4')
    expect(notice).toContain(`Session tokens already used are about ${formatTokens(spent)}`)
  })

  it('settles the summed usage when a 429 is retried into a success', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: 'rate limit' },
        usage: { prompt_tokens: 40, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 5 } },
      }), { status: 429, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(streamResponse([
        sse({
          choices: [{ delta: { content: '好' } }],
          usage: { prompt_tokens: 30, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 2 } },
        }),
        'data: [DONE]\n\n',
      ]))
    vi.stubGlobal('fetch', fetchMock)
    const settled: TokenUsage[] = []
    const result = await runTurn({
      settings: { ...settings, maxRequests: 4, maxSessionTokens: 80_000 },
      transcript: [],
      user: 'go',
      sessionTokens: 0,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: (update) => {
        if (update.settled) settled.push(update.settled.usage)
      },
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.requestsSent).toBe(1)
    expect(result.content).toBe('好')
    expect(result.error).toBeUndefined()
    expect(settled).toEqual([{
      promptTokens: 70,
      completionTokens: 5,
      cachedTokens: 7,
      cacheKnown: true,
      estimated: false,
    }])
    expect(noticeOf(fetchMock.mock.calls[0] ?? [])).toContain('This is request 1 of 4')
    expect(noticeOf(fetchMock.mock.calls[1] ?? [])).toContain('This is request 1 of 4')
  })

  it('settles a billed attempt when the retry is aborted, and keeps earlier edits', async () => {
    const workspace = new MemoryWorkspace({})
    const controller = new AbortController()
    const script = 'write a.txt\nhi\n.'
    let calls = 0
    const fetchMock = vi.fn().mockImplementation(async () => {
      calls += 1
      if (calls === 1) {
        return streamResponse([
          sse({
            choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'ax', arguments: JSON.stringify({ script }) } }] } }],
            usage: { prompt_tokens: 15, completion_tokens: 3 },
          }),
          'data: [DONE]\n\n',
        ])
      }
      if (calls === 2) {
        return new Response(JSON.stringify({
          error: { message: 'rate limit' },
          usage: { prompt_tokens: 9, completion_tokens: 1 },
        }), { status: 429, headers: { 'Content-Type': 'application/json' } })
      }
      controller.abort()
      throw new DOMException('aborted', 'AbortError')
    })
    vi.stubGlobal('fetch', fetchMock)
    const settled: TokenUsage[] = []
    const result = await runTurn({
      settings: { ...settings, maxRequests: 4, maxSessionTokens: 80_000 },
      transcript: [],
      user: 'go',
      sessionTokens: 0,
      signal: controller.signal,
      io: ioFor(workspace),
      onUpdate: (update) => {
        if (update.settled) settled.push(update.settled.usage)
      },
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.stopped).toBe('aborted')
    expect(result.error).toBeUndefined()
    expect(result.requestsSent).toBe(2)
    expect(result.content).toBe('')
    expect(result.edits.map((edit) => edit.path)).toEqual(['a.txt'])
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(settled.map((usage) => usage.promptTokens)).toEqual([15, 9])
    expect(result.transcript.filter((message) => message.role === 'assistant')).toHaveLength(1)
    expect(result.transcript.at(-1)?.role).toBe('tool')
  })

  it('does not settle a final failure that reported no usage', async () => {
    const fetchMock = vi.fn().mockImplementation(() => new Response('down', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)
    const settled: TokenUsage[] = []
    const result = await runTurn({
      settings: { ...settings, maxRequests: 4, maxSessionTokens: 80_000 },
      transcript: [],
      user: 'go',
      sessionTokens: 300,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: (update) => {
        if (update.settled) settled.push(update.settled.usage)
      },
    })
    expect(fetchMock).toHaveBeenCalledTimes(retryPolicy.retries + 1)
    expect(result.requestsSent).toBe(1)
    expect(result.error).toBeInstanceOf(ModelError)
    expect(settled).toEqual([])
    expect(result.transcript.at(-1)).toMatchObject({ role: 'user', content: 'go' })
  })
})

function sentMessages(call: unknown[]): { role: string; content?: unknown }[] {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content?: unknown }[] }
  return body.messages
}

function noticeOf(call: unknown[]): string {
  const notice = sentMessages(call).find((message) => message.role === 'system' && String(message.content).startsWith('Current budget'))
  return String(notice?.content ?? '')
}
