import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sse, streamResponse, textChunks } from '../test/helpers'
import { applyToolDelta, chat, isContextOverflowError, listModels, ModelError, reportedRewriteUsage, reportedSpentUsage, retryPolicy, rewrite, rewriteMessages, stripThink, type OaiToolCall, type Settings } from './openai'
import { estimateUsage, readModels, suggestContext } from './usage'

const settings: Settings = { baseUrl: 'http://model.test/v1', model: 'm', apiKey: 'k' }
const signal = () => new AbortController().signal

beforeEach(() => {
  retryPolicy.baseMs = 1
})
afterEach(() => {
  vi.unstubAllGlobals()
  retryPolicy.baseMs = 700
})

describe('tool call deltas', () => {
  it('starts a new call when the server omits index but sends a new id', () => {
    const calls = new Map<number, OaiToolCall>()
    applyToolDelta(calls, { id: 'a', function: { name: 'ax', arguments: '{"script":' } })
    applyToolDelta(calls, { function: { arguments: '"ls"}' } })
    applyToolDelta(calls, { id: 'b', function: { name: 'ax', arguments: '{"script":"pwd"}' } })
    expect([...calls.values()].map((call) => [call.id, call.function.arguments])).toEqual([
      ['a', '{"script":"ls"}'],
      ['b', '{"script":"pwd"}'],
    ])
  })
})

describe('stripThink', () => {
  it('removes closed and unfinished reasoning blocks', () => {
    expect(stripThink('<think>plan</think>\nAnswer')).toBe('Answer')
    expect(stripThink('Answer <think>still thinking')).toBe('Answer ')
    expect(stripThink('plain')).toBe('plain')
  })
})

describe('streaming', () => {
  it('reads a final data line without a trailing newline and skips junk chunks', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      streamResponse([
        ': keep-alive\n\n',
        'data: {not json}\n\n',
        sse({ choices: [{ delta: { content: 'he' } }] }),
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'llo' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}`,
      ]),
    )
    vi.stubGlobal('fetch', fetchMock)
    const seen: string[] = []
    const draft = await chat(settings, [{ role: 'user', content: 'hi' }], signal(), (text) => seen.push(text))
    expect(draft.content).toBe('hello')
    expect(seen.at(-1)).toBe('hello')
    expect(draft.usage).toMatchObject({ promptTokens: 5, completionTokens: 2, estimated: false })
  })

  it('hides <think> text from the streamed answer', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(streamResponse(textChunks('<think>secret</think>Done'))))
    const seen: string[] = []
    const draft = await chat(settings, [], signal(), (text) => seen.push(text))
    expect(draft.content).toBe('Done')
    expect(seen.every((text) => !text.includes('secret'))).toBe(true)
  })

  it('falls back to a plain request when the server rejects streaming with 400', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'stream unsupported' } }), { status: 400 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'plain ok' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    const draft = await chat(settings, [], signal(), () => undefined)
    expect(draft.content).toBe('plain ok')
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)).stream).toBe(false)
  })

  it('falls back to a plain request when the stream opens with an error event', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(streamResponse([sse({ error: { message: 'no streaming for this model' } })]))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'plain ok' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    expect((await chat(settings, [], signal(), () => undefined)).content).toBe('plain ok')
  })
})

describe('errors and retries', () => {
  it('retries a 503 and then succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('overloaded', { status: 503 }))
      .mockResolvedValueOnce(streamResponse(textChunks('ok')))
    vi.stubGlobal('fetch', fetchMock)
    expect((await chat(settings, [], signal(), () => undefined)).content).toBe('ok')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('retries connection failures, then reports them as a network ModelError', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    vi.stubGlobal('fetch', fetchMock)
    const error = await chat(settings, [], signal(), () => undefined).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ModelError)
    expect((error as ModelError).network).toBe(true)
    expect((error as ModelError).message).toContain('http://model.test/v1')
    expect(fetchMock).toHaveBeenCalledTimes(retryPolicy.retries + 1)
  })

  it('does not retry auth errors and surfaces the server message', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 }))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await chat(settings, [], signal(), () => undefined).catch((caught: unknown) => caught)) as ModelError
    expect(error.status).toBe(401)
    expect(error.message).toContain('bad key')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries a 500 that mentions context length with the same messages', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'context length exceeded upstream' } }), { status: 500 }))
      .mockResolvedValueOnce(streamResponse(textChunks('ok')))
    vi.stubGlobal('fetch', fetchMock)
    expect((await chat(settings, [{ role: 'user', content: 'hi' }], signal(), () => undefined)).content).toBe('ok')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const first = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { messages: unknown[] }
    const second = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as { messages: unknown[] }
    expect(second.messages).toEqual(first.messages)
  })

  it('does not resend the same messages when a 400 is a context overflow', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: {
        message: "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.",
        code: 'context_length_exceeded',
      },
      usage: { prompt_tokens: 9000, completion_tokens: 0 },
    }), { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await chat(settings, [{ role: 'user', content: 'hi' }], signal(), () => undefined).catch((caught: unknown) => caught)) as ModelError
    expect(isContextOverflowError(error)).toBe(true)
    expect(error.status).toBe(400)
    expect(error.usage).toMatchObject({ promptTokens: 9000, completionTokens: 0, estimated: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('treats HTTP 413 as context overflow without a second same-payload try', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('Payload Too Large', { status: 413 }))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await chat(settings, [], signal(), () => undefined).catch((caught: unknown) => caught)) as ModelError
    expect(isContextOverflowError(error)).toBe(true)
    expect(error.status).toBe(413)
    expect(error.usage).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not fall back to a plain request when the stream opens with a context overflow', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      sse({ error: { message: 'exceeds the context window' }, usage: { prompt_tokens: 50, completion_tokens: 1 } }),
    ]))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await chat(settings, [], signal(), () => undefined).catch((caught: unknown) => caught)) as ModelError
    expect(isContextOverflowError(error)).toBe(true)
    expect(error.status).toBeUndefined()
    expect(error.usage).toMatchObject({ promptTokens: 50, completionTokens: 1 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not retry once the caller aborted', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockImplementation(async () => {
      controller.abort()
      throw new DOMException('aborted', 'AbortError')
    })
    vi.stubGlobal('fetch', fetchMock)
    const error = await chat(settings, [], controller.signal, () => undefined).catch((caught: unknown) => caught)
    expect((error as Error).name).toBe('AbortError')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('chat usage across retries', () => {
  it('retries a 429 and then returns the sum of both reported usages', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(429, 'rate limit', { prompt: 10, completion: 1, cached: 4 }))
      .mockResolvedValueOnce(streamResponse([
        sse({
          choices: [{ delta: { content: 'ok' } }],
          usage: { prompt_tokens: 8, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } },
        }),
        'data: [DONE]\n\n',
      ]))
    vi.stubGlobal('fetch', fetchMock)
    const draft = await chat(settings, [{ role: 'user', content: 'hi' }], signal(), () => undefined)
    expect(draft.content).toBe('ok')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(draft.usage).toEqual({ promptTokens: 18, completionTokens: 6, cachedTokens: 7, cacheKnown: true, estimated: false })
    for (const index of [0, 1]) {
      const body = posted(fetchMock, index)
      expect(body.temperature).toBe(0.2)
      expect(body.stream).toBe(true)
      expect(body.tools).toBeDefined()
      expect(body.messages).toEqual([{ role: 'user', content: 'hi' }])
    }
  })

  it('sums only the attempts that reported usage', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(500, 'a', { prompt: 10, completion: 1, cached: 2 }))
      .mockResolvedValueOnce(new Response('down', { status: 500 }))
      .mockResolvedValueOnce(errorResponse(500, 'c', { prompt: 7, completion: 3, cached: 1 }))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await chat(settings, [{ role: 'user', content: 'hi' }], signal(), () => undefined).catch((caught: unknown) => caught)) as ModelError
    expect(error).toBeInstanceOf(ModelError)
    expect(error.status).toBe(500)
    expect(error.usage).toEqual({ promptTokens: 17, completionTokens: 4, cachedTokens: 3, cacheKnown: true, estimated: false })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('adds an estimate only for a successful body that omitted usage', async () => {
    const messages = [{ role: 'user' as const, content: 'hi' }]
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(429, 'rate limit', { prompt: 10, completion: 1, cached: 2 }))
      .mockResolvedValueOnce(streamResponse(textChunks('ok')))
    vi.stubGlobal('fetch', fetchMock)
    const draft = await chat(settings, messages, signal(), () => undefined)
    const estimate = estimateUsage(messages, 'ok')
    expect(draft.content).toBe('ok')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(draft.usage).toEqual({
      promptTokens: 10 + estimate.promptTokens,
      completionTokens: 1 + estimate.completionTokens,
      cachedTokens: 2,
      cacheKnown: false,
      estimated: true,
    })
  })

  it('does not estimate three 500s that omit usage', async () => {
    const fetchMock = vi.fn().mockImplementation(() => new Response('down', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await chat(settings, [], signal(), () => undefined).catch((caught: unknown) => caught)) as ModelError
    expect(error).toBeInstanceOf(ModelError)
    expect(error.status).toBe(500)
    expect(error.usage).toBeUndefined()
    expect(reportedSpentUsage(error)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(retryPolicy.retries + 1)
  })

  it('does not retry auth, payment, or missing routes, and keeps reported usage', async () => {
    for (const status of [401, 402, 403, 404]) {
      const fetchMock = vi.fn().mockResolvedValue(errorResponse(status, `nope ${status}`, { prompt: 4, completion: 0 }))
      vi.stubGlobal('fetch', fetchMock)
      const error = (await chat(settings, [], signal(), () => undefined).catch((caught: unknown) => caught)) as ModelError
      expect(error.status, String(status)).toBe(status)
      expect(error.message, String(status)).toContain(`nope ${status}`)
      expect(error.usage, String(status)).toMatchObject({ promptTokens: 4, completionTokens: 0, estimated: false })
      expect(reportedSpentUsage(error)?.usage, String(status)).toEqual(error.usage)
      expect(fetchMock, String(status)).toHaveBeenCalledTimes(1)
      vi.unstubAllGlobals()
    }
  })

  it('keeps usage from a billed stream rejection when the plain fallback succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(400, 'stream unsupported', { prompt: 6, completion: 0 }))
      .mockResolvedValueOnce(Response.json({
        choices: [{ message: { content: 'plain ok' } }],
        usage: { prompt_tokens: 6, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1 } },
      }))
    vi.stubGlobal('fetch', fetchMock)
    const draft = await chat(settings, [{ role: 'user', content: 'hi' }], signal(), () => undefined)
    expect(draft.content).toBe('plain ok')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(posted(fetchMock, 0).stream).toBe(true)
    expect(posted(fetchMock, 1).stream).toBe(false)
    expect(posted(fetchMock, 1).messages).toEqual(posted(fetchMock, 0).messages)
    expect(draft.usage).toEqual({ promptTokens: 12, completionTokens: 2, cachedTokens: 1, cacheKnown: true, estimated: false })
  })

  it('exposes usage from a billed attempt when a later attempt is aborted', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (fetchMock.mock.calls.length === 1) {
        return errorResponse(429, 'rate limit', { prompt: 6, completion: 2, cached: 1 })
      }
      controller.abort()
      throw new DOMException('aborted', 'AbortError')
    })
    vi.stubGlobal('fetch', fetchMock)
    const error = await chat(settings, [{ role: 'user', content: 'hi' }], controller.signal, () => undefined).catch((caught: unknown) => caught)
    expect((error as Error).name).toBe('AbortError')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const spent = reportedSpentUsage(error)
    expect(spent?.usage).toEqual({
      promptTokens: 6,
      completionTokens: 2,
      cachedTokens: 1,
      cacheKnown: true,
      estimated: false,
    })
    expect(reportedRewriteUsage(error)).toEqual(spent)
    expect(spent?.seconds).toBeGreaterThan(0)
  })

  it('does not send again when the retry wait is aborted, and keeps the billed usage', async () => {
    retryPolicy.baseMs = 300
    const controller = new AbortController()
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (fetchMock.mock.calls.length === 1) {
        setTimeout(() => controller.abort(), 20)
        return errorResponse(500, 'unavailable', { prompt: 4, completion: 1 })
      }
      return streamResponse(textChunks('should-not'))
    })
    vi.stubGlobal('fetch', fetchMock)
    const error = await chat(settings, [], controller.signal, () => undefined).catch((caught: unknown) => caught)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(controller.signal.aborted).toBe(true)
    expect(error).toBeInstanceOf(ModelError)
    expect((error as ModelError).status).toBe(500)
    expect(reportedSpentUsage(error)?.usage).toMatchObject({ promptTokens: 4, completionTokens: 1, estimated: false })
  })
})

describe('isContextOverflowError', () => {
  const matching = [
    "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens.",
    'context_length_exceeded (HTTP 400)',
    'Context window is full',
    'too many tokens in the prompt',
    'maximum context length exceeded',
    'the prompt is too long',
    'prompt too long for this model',
    'the request exceeds the context',
    "exceeds the model's context length",
    'token limit reached',
    'max_tokens is larger than the model allows',
    'you requested too many tokens',
    'the request exceeds the available context size',
  ]

  it('matches overflow wording on 400 and on a stream error with no status', () => {
    for (const message of matching) {
      expect(isContextOverflowError(new ModelError(message, 400)), message).toBe(true)
      expect(isContextOverflowError(new ModelError(message)), message).toBe(true)
    }
  })

  it('treats every 413 as overflow, and rejects unrelated failures', () => {
    expect(isContextOverflowError(new ModelError('Payload Too Large', 413))).toBe(true)
    expect(isContextOverflowError(new ModelError('', 413))).toBe(true)
    expect(isContextOverflowError(new ModelError('stream unsupported', 413))).toBe(true)
    const unrelated = [
      [400, 'stream unsupported'],
      [400, 'invalid request JSON'],
      [400, 'you must provide a model'],
      [400, ''],
      [401, 'maximum context length'],
      [403, 'context length exceeded'],
      [404, 'model not found'],
      [429, 'token limit'],
      [500, 'context length exceeded'],
      [408, 'context window exceeded'],
    ] as const
    for (const [status, message] of unrelated) {
      expect(isContextOverflowError(new ModelError(message, status)), `${status} ${message}`).toBe(false)
    }
    expect(isContextOverflowError(new ModelError('stream unsupported'))).toBe(false)
    expect(isContextOverflowError(new Error('maximum context length'))).toBe(false)
    expect(isContextOverflowError('context length exceeded')).toBe(false)
  })
})

function posted(fetchMock: ReturnType<typeof vi.fn>, index = 0) {
  const init = fetchMock.mock.calls[index]?.[1] as { body?: string } | undefined
  return JSON.parse(String(init?.body)) as {
    model?: string
    temperature?: number
    messages?: unknown
    tools?: unknown
    stream?: unknown
  }
}

function errorResponse(status: number, message: string, usage?: { prompt: number; completion: number; cached?: number }) {
  const body: Record<string, unknown> = { error: { message } }
  if (usage) {
    body.usage = {
      prompt_tokens: usage.prompt,
      completion_tokens: usage.completion,
      prompt_tokens_details: { cached_tokens: usage.cached ?? 0 },
    }
  }
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('rewrite', () => {
  it('strips fences and reasoning from the replacement', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: '<think>x</think>```ts\nconst a = 1\n```' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await rewrite(settings, 'a.ts', 'const a = 0', 'make it 1', signal())
    expect(result.text).toBe('const a = 1')
    const body = posted(fetchMock)
    expect(body.messages).toEqual(rewriteMessages('a.ts', 'const a = 0', 'make it 1'))
    const messages = body.messages as { content: string }[]
    expect(messages[0]?.content).not.toContain('visible UI')
    expect(body.temperature).toBe(0)
    expect(body.tools).toBeUndefined()
    expect(body.stream).toBeUndefined()
    expect(result.usage.estimated).toBe(true)
    expect(result.billed).toBeNull()
    expect(result.usage.promptTokens).toBeGreaterThan(0)
  })

  it('refuses an empty reply instead of wiping the selection', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: '  ' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    const error = await rewrite(settings, 'a.ts', 'code', 'x', signal()).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ModelError)
    expect((error as ModelError).message).toMatch(/empty/)
    expect((error as ModelError).usage).toBeUndefined()
    expect(reportedRewriteUsage(error)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps provider usage on an empty reply and does not estimate or retry it', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      choices: [{ message: { content: ' \n' } }],
      usage: { prompt_tokens: 15, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 2 } },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await rewrite(settings, 'a.ts', 'code', 'x', signal()).catch((caught: unknown) => caught)) as ModelError
    expect(error.message).toMatch(/empty/)
    expect(error.usage).toEqual({ promptTokens: 15, completionTokens: 1, cachedTokens: 2, cacheKnown: true, estimated: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('rewrite retries', () => {
  it('retries a 429 and then returns the rewrite with both reported usages', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(429, 'rate limit', { prompt: 10, completion: 1, cached: 4 }))
      .mockResolvedValueOnce(Response.json({
        choices: [{ message: { content: 'const a = 2' } }],
        usage: { prompt_tokens: 8, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } },
      }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await rewrite(settings, 'a.ts', 'const a = 0', 'make it 2', signal())
    expect(result.text).toBe('const a = 2')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.usage).toEqual({ promptTokens: 18, completionTokens: 6, cachedTokens: 7, cacheKnown: true, estimated: false })
    expect(result.billed).toEqual(result.usage)
    for (const index of [0, 1]) {
      const body = posted(fetchMock, index)
      expect(body).toMatchObject({ model: 'm', temperature: 0, messages: rewriteMessages('a.ts', 'const a = 0', 'make it 2') })
      expect(body.tools).toBeUndefined()
      expect(body.stream).toBeUndefined()
      expect(Object.keys(body).sort()).toEqual(['messages', 'model', 'temperature'])
    }
  })

  it('retries twice on 500 and then returns the rewrite', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('a', { status: 500 }))
      .mockResolvedValueOnce(new Response('b', { status: 500 }))
      .mockResolvedValueOnce(Response.json({
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await rewrite(settings, 'a.ts', 'code', 'x', signal())
    expect(result.text).toBe('ok')
    expect(result.usage).toMatchObject({ promptTokens: 3, completionTokens: 1, estimated: false })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('stops after three 500s and does not estimate a body with no usage', async () => {
    const fetchMock = vi.fn().mockImplementation(() => new Response('down', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await rewrite(settings, 'a.ts', 'code', 'x', signal()).catch((caught: unknown) => caught)) as ModelError
    expect(error).toBeInstanceOf(ModelError)
    expect(error.status).toBe(500)
    expect(error.usage).toBeUndefined()
    expect(reportedRewriteUsage(error)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(retryPolicy.retries + 1)
  })

  it('sums only the attempts that reported usage', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(500, 'a', { prompt: 10, completion: 1, cached: 2 }))
      .mockResolvedValueOnce(new Response('down', { status: 500 }))
      .mockResolvedValueOnce(errorResponse(500, 'c', { prompt: 7, completion: 3, cached: 1 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'nope' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await rewrite(settings, 'a.ts', 'code', 'x', signal()).catch((caught: unknown) => caught)) as ModelError
    expect(error.status).toBe(500)
    expect(error.usage).toEqual({ promptTokens: 17, completionTokens: 4, cachedTokens: 3, cacheKnown: true, estimated: false })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('does not retry auth, payment, or missing routes', async () => {
    for (const status of [401, 402, 403, 404]) {
      const fetchMock = vi.fn().mockResolvedValue(errorResponse(status, `nope ${status}`, { prompt: 4, completion: 0 }))
      vi.stubGlobal('fetch', fetchMock)
      const error = (await rewrite(settings, 'a.ts', 'code', 'x', signal()).catch((caught: unknown) => caught)) as ModelError
      expect(error.status, String(status)).toBe(status)
      expect(error.message, String(status)).toContain(`nope ${status}`)
      expect(error.usage, String(status)).toMatchObject({ promptTokens: 4, completionTokens: 0, estimated: false })
      expect(fetchMock, String(status)).toHaveBeenCalledTimes(1)
      vi.unstubAllGlobals()
    }
  })

  it('does not retry a context overflow', async () => {
    const overflow = "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens."
    const fetchMock = vi.fn().mockResolvedValue(errorResponse(400, overflow, { prompt: 9000, completion: 0 }))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await rewrite(settings, 'a.ts', 'code', 'x', signal()).catch((caught: unknown) => caught)) as ModelError
    expect(isContextOverflowError(error)).toBe(true)
    expect(error.status).toBe(400)
    expect(error.usage).toMatchObject({ promptTokens: 9000, completionTokens: 0, estimated: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    vi.unstubAllGlobals()
    const tooLarge = vi.fn().mockResolvedValue(new Response('Payload Too Large', { status: 413 }))
    vi.stubGlobal('fetch', tooLarge)
    const huge = (await rewrite(settings, 'a.ts', 'code', 'x', signal()).catch((caught: unknown) => caught)) as ModelError
    expect(isContextOverflowError(huge)).toBe(true)
    expect(huge.status).toBe(413)
    expect(huge.usage).toBeUndefined()
    expect(tooLarge).toHaveBeenCalledTimes(1)
  })

  it('does not retry an unrelated 400', async () => {
    const fetchMock = vi.fn().mockResolvedValue(errorResponse(400, 'invalid request JSON'))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await rewrite(settings, 'a.ts', 'code', 'x', signal()).catch((caught: unknown) => caught)) as ModelError
    expect(isContextOverflowError(error)).toBe(false)
    expect(error.status).toBe(400)
    expect(error.usage).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries a 500 that mentions context length', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(500, 'context length exceeded upstream'))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'ok' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    expect((await rewrite(settings, 'a.ts', 'code', 'x', signal())).text).toBe('ok')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(posted(fetchMock, 1).messages).toEqual(posted(fetchMock, 0).messages)
  })

  it('retries connection failures', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'))
    vi.stubGlobal('fetch', fetchMock)
    const error = (await rewrite(settings, 'a.ts', 'code', 'x', signal()).catch((caught: unknown) => caught)) as ModelError
    expect(error).toBeInstanceOf(ModelError)
    expect(error.network).toBe(true)
    expect(error.usage).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(retryPolicy.retries + 1)
  })

  it('does not retry once the caller aborted', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockImplementation(async () => {
      controller.abort()
      throw new DOMException('aborted', 'AbortError')
    })
    vi.stubGlobal('fetch', fetchMock)
    const error = await rewrite(settings, 'a.ts', 'code', 'x', controller.signal).catch((caught: unknown) => caught)
    expect((error as Error).name).toBe('AbortError')
    expect(reportedRewriteUsage(error)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not start another fetch when the retry itself is aborted', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (fetchMock.mock.calls.length === 1) {
        return errorResponse(429, 'rate limit', { prompt: 6, completion: 2, cached: 1 })
      }
      controller.abort()
      throw new DOMException('aborted', 'AbortError')
    })
    vi.stubGlobal('fetch', fetchMock)
    const error = await rewrite(settings, 'a.ts', 'const a = 0', 'rename', controller.signal).catch((caught: unknown) => caught)
    expect((error as Error).name).toBe('AbortError')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(reportedRewriteUsage(error)?.usage).toEqual({
      promptTokens: 6,
      completionTokens: 2,
      cachedTokens: 1,
      cacheKnown: true,
      estimated: false,
    })
  })
})

describe('model lists', () => {
  it('keeps only chat-completions models from a gateway list', () => {
    const models = readModels({
      data: [
        { id: 'claude-x', supported_endpoints: ['/messages'], context_length: 1_000_000 },
        { id: 'deepseek/deepseek-v4-flash', supported_endpoints: ['/chat/completions', '/messages'], context_length: 1_000_000 },
        { id: 'deepseek/deepseek-v4.1-flash', supported_endpoints: ['/chat/completions'], context_length: 1_000_000 },
        { id: 'plain-model' },
      ],
    })
    expect(models).toEqual([
      { id: 'deepseek/deepseek-v4-flash', contextWindow: 1_000_000 },
      { id: 'deepseek/deepseek-v4.1-flash', contextWindow: 1_000_000 },
      { id: 'plain-model' },
    ])
  })

  it('listModels sends the bearer key', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: [{ id: 'a' }] }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await listModels(settings, signal())).toEqual([{ id: 'a' }])
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('http://model.test/v1/models')
    const init = fetchMock.mock.calls[0]?.[1] as { headers: Headers }
    expect(init.headers.get('Authorization')).toBe('Bearer k')
  })

  it('knows context sizes for newer model families without mistaking them for o-series', () => {
    expect(suggestContext('deepseek/deepseek-v4-flash')).toBe(1_000_000)
    expect(suggestContext('deepseek/deepseek-v4.1-flash')).toBe(1_000_000)
    expect(suggestContext('moonshotai/Kimi-K2.7-Code')).toBe(256_000)
    expect(suggestContext('moonshotai/Kimi-K3')).toBe(1_000_000)
    expect(suggestContext('o3-mini')).toBe(200_000)
    expect(suggestContext('gpt-4o')).toBe(128_000)
    expect(suggestContext('totally-unknown')).toBeUndefined()
  })
})
