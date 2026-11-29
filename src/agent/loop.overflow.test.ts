import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VerificationState } from '../model/verification'
import { ioFor, sse, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { runTurn } from './loop'
import { isContextOverflowError, ModelError, type OaiMessage, type Settings } from './openai'
import { buildRequestPreview, fittedPayload, overflowPayloadFit } from './preview'
import { MAX_ROUNDS } from './rounds'
import { estimateMessages, formatTokens, type TokenUsage } from './usage'

const contextWindow = 32_768
const longTool = `${'H'.repeat(1_500)}${'m'.repeat(900)}TAILMARK`
const unsavedPaths = ['src/app.ts']
const verification: VerificationState = {
  editEpoch: 1,
  lastCommand: { command: 'npm test', code: 0, outputExcerpt: 'ok', at: 1, disposition: 'ran' },
  lastTest: { command: 'npm test', code: 0, outputExcerpt: 'ok', at: 1, disposition: 'ran', fresh: true },
}
const settings: Settings = {
  baseUrl: 'http://model.test/v1',
  model: 'test',
  apiKey: '',
  contextWindow,
  maxRequests: 2,
  maxSessionTokens: 80_000,
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('context overflow refit', () => {
  it('sends one tighter fit after a context overflow and keeps the ordinary preview', async () => {
    const transcript = prior(charsThatSplit())
    const settled: TokenUsage[] = []
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody({ prompt_tokens: 2500, completion_tokens: 0 }))
      .mockResolvedValueOnce(streamResponse([
        sse({ choices: [{ delta: { content: '好' } }], usage: { prompt_tokens: 80, completion_tokens: 4 } }),
        'data: [DONE]\n\n',
      ]))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript,
      user: '现在',
      verification,
      unsavedPaths,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({ 'src/app.ts': 'local' })),
      onUpdate: (update) => {
        if (update.settled) settled.push(update.settled.usage)
      },
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const first = sentMessages(fetchMock.mock.calls[0] ?? [])
    const retry = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(streamFlag(fetchMock.mock.calls[1] ?? [])).toBe(true)
    expect(estimateMessages(retry)).toBeLessThan(estimateMessages(first))
    expect(JSON.stringify(first)).toContain(longTool)
    expect(JSON.stringify(first)).not.toContain('Older tool results were truncated')
    expect(JSON.stringify(first)).not.toContain('Earlier conversation was omitted')
    expect(JSON.stringify(retry)).toContain('Older tool results were truncated')
    expect(JSON.stringify(retry)).not.toContain(longTool)
    expect(notice(first)).toContain('This is request 1 of 2')
    expect(notice(retry)).toContain('This is request 1 of 2')
    expect(notice(first)).toContain('Session tokens already used are about 0')
    expect(notice(retry)).toContain(`Session tokens already used are about ${formatTokens(2500)}`)
    for (const messages of [first, retry]) {
      const text = JSON.stringify(messages)
      expect(text).toContain('Current verification evidence')
      expect(text).toContain('npm test')
      expect(text).toContain('Unsaved editor buffers')
      expect(text).toContain('src/app.ts')
      expect(text).toContain(`This is tool round 1 of ${MAX_ROUNDS}`)
      expect(messages.at(-1)?.content).toBe('现在')
    }
    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow,
      verification,
      maxRequests: 2,
      maxSessionTokens: 80_000,
      requestsSent: 0,
      sessionTokens: 0,
      unsavedPaths,
    })
    expect(preview.estimatedTokens).toBe(estimateMessages(first))
    expect(preview.estimatedTokens).toBeGreaterThan(estimateMessages(retry))
    expect(preview.shortenedToolResults).toBe(0)
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('好')
    expect(result.requestsSent).toBe(1)
    expect(result.edits).toEqual([])
    expect(settled.map((usage) => usage.promptTokens)).toEqual([2500, 80])
    expect(result.transcript.some((message) => message.role === 'system')).toBe(false)
    expect(result.transcript.find((message) => message.tool_call_id === 'old')?.content).toBe(longTool)
    const stored = JSON.stringify(result.transcript)
    expect(stored).not.toContain('Older tool results were truncated')
    expect(stored).not.toContain('Earlier conversation was omitted')
    expect(stored).not.toContain('Current verification evidence')
    expect(stored).not.toContain('Current budget')
    expect(stored).not.toContain('Unsaved editor buffers')
    expect(stored).not.toContain('Current tool-round budget')
  })

  it('refits a stream error that reports overflow before any assistant text', async () => {
    const settled: TokenUsage[] = []
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse([
        sse({ error: { message: 'prompt is too long' }, usage: { prompt_tokens: 2500, completion_tokens: 0 } }),
      ]))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript: prior(charsThatSplit()),
      user: '现在',
      verification,
      unsavedPaths,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: (update) => {
        if (update.settled) settled.push(update.settled.usage)
      },
    })
    expect(result.content).toBe('好')
    expect(result.requestsSent).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(streamFlag(fetchMock.mock.calls[1] ?? [])).toBe(true)
    expect(estimateMessages(sentMessages(fetchMock.mock.calls[1] ?? []))).toBeLessThan(estimateMessages(sentMessages(fetchMock.mock.calls[0] ?? [])))
    expect(settled[0]?.promptTokens).toBe(2500)
  })

  it('leaves a stream-unsupported 400 on the plain fallback with the same messages', async () => {
    const transcript = prior(charsThatSplit())
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'stream unsupported' } }), { status: 400 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'plain ok' } }], usage: { prompt_tokens: 11, completion_tokens: 2 } }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript,
      user: '现在',
      verification,
      unsavedPaths,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(result.content).toBe('plain ok')
    expect(result.requestsSent).toBe(1)
    expect(result.error).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const first = sentMessages(fetchMock.mock.calls[0] ?? [])
    const second = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(second).toEqual(first)
    expect(streamFlag(fetchMock.mock.calls[0] ?? [])).toBe(true)
    expect(streamFlag(fetchMock.mock.calls[1] ?? [])).toBe(false)
    expect(JSON.stringify(first)).toContain(longTool)
    expect(JSON.stringify(first)).not.toContain('Older tool results were truncated')
    expect(JSON.stringify(result.transcript)).not.toContain('Older tool results were truncated')
    expect(result.transcript.find((message) => message.tool_call_id === 'old')?.content).toBe(longTool)
  })

  it('does not refit after assistant text has already streamed', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      sse({ choices: [{ delta: { content: '已经开始' } }] }),
      sse({ error: { message: 'maximum context length exceeded' } }),
    ]))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript: prior(charsThatSplit()),
      user: '现在',
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.content).toBe('已经开始')
    expect(result.requestsSent).toBe(1)
    expect(isContextOverflowError(result.error)).toBe(true)
    expect(result.transcript.at(-1)).toMatchObject({ role: 'user', content: '现在' })
    expect(JSON.stringify(result.transcript)).not.toContain('Earlier conversation was omitted')
    expect(JSON.stringify(result.transcript)).not.toContain('Older tool results were truncated')
  })

  it('surfaces a second overflow without a third send or a second request count', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody())
      .mockResolvedValueOnce(overflowBody())
    vi.stubGlobal('fetch', fetchMock)
    const settled: TokenUsage[] = []
    const result = await runTurn({
      settings,
      transcript: prior(charsThatSplit()),
      user: '现在',
      verification,
      unsavedPaths,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: (update) => {
        if (update.settled) settled.push(update.settled.usage)
      },
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.requestsSent).toBe(1)
    expect(result.error).toBeInstanceOf(ModelError)
    expect(isContextOverflowError(result.error)).toBe(true)
    expect(settled).toEqual([])
    expect(estimateMessages(sentMessages(fetchMock.mock.calls[1] ?? []))).toBeLessThan(estimateMessages(sentMessages(fetchMock.mock.calls[0] ?? [])))
    expect(JSON.stringify(sentMessages(fetchMock.mock.calls[1] ?? []))).toContain('Older tool results were truncated')
    expect(result.transcript.find((message) => message.tool_call_id === 'old')?.content).toBe(longTool)
    expect(result.transcript.at(-1)).toMatchObject({ role: 'user', content: '现在' })
    expect(JSON.stringify(result.transcript)).not.toContain('Older tool results were truncated')
  })

  it('keeps a file written earlier in the turn when a later 413 is refit once', async () => {
    const workspace = new MemoryWorkspace({})
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'write a.txt\nhi\n.')))
      .mockResolvedValueOnce(new Response('Payload Too Large', { status: 413 }))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const roomy: Settings = { ...settings, maxRequests: 4 }
    const result = await runTurn({
      settings: roomy,
      transcript: [],
      user: 'go',
      signal: new AbortController().signal,
      io: ioFor(workspace),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('好')
    expect(result.requestsSent).toBe(2)
    expect(result.edits.map((edit) => edit.path)).toEqual(['a.txt'])
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(notice(sentMessages(fetchMock.mock.calls[1] ?? []))).toContain('This is request 2 of 4')
    expect(notice(sentMessages(fetchMock.mock.calls[2] ?? []))).toContain('This is request 2 of 4')
    expect(streamFlag(fetchMock.mock.calls[2] ?? [])).toBe(true)
    expect(JSON.stringify(result.transcript)).toContain('hi')
    expect(JSON.stringify(result.transcript)).not.toContain('Older tool results were truncated')
  })
})

function overflowBody(usage?: { prompt_tokens: number; completion_tokens: number }): Response {
  return new Response(JSON.stringify({
    error: {
      message: "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.",
      code: 'context_length_exceeded',
    },
    ...(usage ? { usage } : {}),
  }), { status: 400, headers: { 'Content-Type': 'application/json' } })
}

function prior(chars: number): OaiMessage[] {
  return [
    { role: 'user', content: '旧'.repeat(chars) },
    toolCall('old', 'cat old.log'),
    { role: 'tool', tool_call_id: 'old', content: longTool },
    { role: 'assistant', content: '中间' },
    { role: 'user', content: '再看一眼' },
    toolCall('new', 'pwd'),
    { role: 'tool', tool_call_id: 'new', content: 'd src' },
  ]
}

function toolCall(id: string, script: string): OaiMessage {
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name: 'ax', arguments: JSON.stringify({ script }) } }],
  }
}

let splitChars = 0

function charsThatSplit(): number {
  if (splitChars) return splitChars
  for (let chars = 400; chars <= 24_000; chars += 200) {
    const normal = fitAt(chars)
    const tight = fitAt(chars, true)
    const normalText = JSON.stringify(normal)
    const tightText = JSON.stringify(tight)
    if (
      normalText.includes(longTool)
      && !normalText.includes('Older tool results were truncated')
      && !normalText.includes('Earlier conversation was omitted')
      && tightText.includes('Older tool results were truncated')
      && !tightText.includes(longTool)
      && estimateMessages(tight) < estimateMessages(normal)
    ) {
      splitChars = chars
      return chars
    }
  }
  throw new Error('no history size separates the ordinary fit from the overflow fit')
}

function fitAt(chars: number, tight = false): OaiMessage[] {
  return fittedPayload(
    [...prior(chars), { role: 'user', content: '现在' }],
    'default',
    contextWindow,
    verification,
    { maxRequests: 2, maxSessionTokens: 80_000, requestsSent: 0, sessionTokens: 0 },
    { round: 0, maxRounds: MAX_ROUNDS },
    unsavedPaths,
    tight ? overflowPayloadFit(contextWindow) : null,
  )
}

function sentMessages(call: unknown[]): { role: string; content?: unknown }[] {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content?: unknown }[] }
  return body.messages
}

function streamFlag(call: unknown[]): boolean {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as { stream?: boolean }
  return body.stream === true
}

function notice(messages: { role: string; content?: unknown }[]): string {
  const found = messages.find((message) => message.role === 'system' && String(message.content).startsWith('Current budget'))
  return String(found?.content ?? '')
}
