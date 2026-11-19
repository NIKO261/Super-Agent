import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sse, streamResponse, textChunks } from '../test/helpers'
import { applyToolDelta, chat, listModels, ModelError, retryPolicy, rewrite, stripThink, type OaiToolCall, type Settings } from './openai'
import { readModels, suggestContext } from './usage'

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

describe('rewrite', () => {
  it('strips fences and reasoning from the replacement', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: '<think>x</think>```ts\nconst a = 1\n```' } }] }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await rewrite(settings, 'a.ts', 'const a = 0', 'make it 1', signal())
    expect(result.text).toBe('const a = 1')
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { messages: { content: string }[] }
    expect(body.messages[0]?.content).not.toContain('visible UI')
  })

  it('refuses an empty reply instead of wiping the selection', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: '  ' } }] })))
    await expect(rewrite(settings, 'a.ts', 'code', 'x', signal())).rejects.toThrow(/empty/)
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
