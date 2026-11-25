import { describe, expect, it, vi } from 'vitest'
import { MemoryWorkspace } from '../workspace/memory'
import { sampleFiles } from '../workspace/sample'
import { runTurn, type TurnUpdate } from './loop'
import { systemPrompt } from './prompt'
import type { Settings } from './openai'

const settings: Settings = { baseUrl: 'http://model.test/v1', model: 'test', apiKey: '' }

function sse(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`
}

describe('agent loop', () => {
  it('runs one ax script and keeps the tool result compact', async () => {
    const workspace = new MemoryWorkspace(sampleFiles)
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce(
        streamResponse([
          sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'ax', arguments: '' } }] } }] }),
          sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ script: 'ls' }).slice(0, 12) } }] } }] }),
          sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ script: 'ls' }).slice(12) } }] } }] }),
          'data: [DONE]\n\n',
        ]),
      )
      .mockResolvedValueOnce(
        streamResponse([
          sse({ choices: [{ delta: { content: '有 src 和 tests。' } }] }),
          'data: [DONE]\n\n',
        ]),
      )
    vi.stubGlobal('fetch', fetchMock)
    try {
      const result = await runTurn({
        settings,
        transcript: [],
        user: '列出文件',
        signal: new AbortController().signal,
        io: {
          list: (dir) => workspace.list(dir),
          listAll: () => workspace.listAll(),
          read: (path) => workspace.read(path),
          write: (path, content) => workspace.write(path, content),
          remove: (path) => workspace.remove(path),
          rename: (from, to) => workspace.rename(from, to),
          mkdir: (path) => workspace.mkdir(path),
          exec: (command, signal) => workspace.exec(command, signal),
        },
        onUpdate: () => undefined,
      })
      expect(result.content).toBe('有 src 和 tests。')
      expect(result.tools[0]?.output).toContain('d src')
      expect(result.tools[0]?.status).toBe('ok')
      const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as { messages: { role: string; content: string }[] }
      const tool = secondBody.messages.find((message) => message.role === 'tool')
      expect(tool?.content).toContain('f package.json')
      expect(tool?.content.length).toBeLessThan(400)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps reported usage from each round', async () => {
    const workspace = new MemoryWorkspace(sampleFiles)
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce(streamResponse([
        sse({ choices: [{ delta: { content: '' } }], usage: { prompt_tokens: 120, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 30 } } }),
        'data: [DONE]\n\n',
      ]))
    vi.stubGlobal('fetch', fetchMock)
    const settled: TurnUpdate['settled'][] = []
    try {
      await runTurn({
        settings,
        transcript: [],
        user: 'hi',
        signal: new AbortController().signal,
        io: {
          list: (dir) => workspace.list(dir),
          listAll: () => workspace.listAll(),
          read: (path) => workspace.read(path),
          write: (path, content) => workspace.write(path, content),
          remove: (path) => workspace.remove(path),
          rename: (from, to) => workspace.rename(from, to),
          mkdir: (path) => workspace.mkdir(path),
          exec: (command, signal) => workspace.exec(command, signal),
        },
        onUpdate: (update) => {
          if (update.settled) settled.push(update.settled)
        },
      })
      expect(settled).toHaveLength(1)
      expect(settled[0]?.usage).toMatchObject({ promptTokens: 120, completionTokens: 8, cachedTokens: 30, cacheKnown: true })
      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { stream_options?: { include_usage?: boolean } }
      expect(body.stream_options?.include_usage).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('uses the interface prompt only when the user is building UI', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(streamResponse([sse({ choices: [{ delta: { content: '好' } }] }), 'data: [DONE]\n\n'])))
    vi.stubGlobal('fetch', fetchMock)
    const io = {
      list: async () => [],
      listAll: async () => [],
      read: async () => '',
      write: async () => undefined,
      remove: async () => undefined,
      rename: async () => undefined,
      mkdir: async () => undefined,
      exec: async () => ({ code: 0, output: '' }),
    }
    try {
      await runTurn({ settings, transcript: [], user: '列出文件', signal: new AbortController().signal, io, onUpdate: () => undefined })
      await runTurn({ settings, transcript: [], user: '做一个登录页面', signal: new AbortController().signal, io, onUpdate: () => undefined })
      const system = (index: number) => {
        const body = JSON.parse(String(fetchMock.mock.calls[index]?.[1]?.body)) as { messages: { role: string; content: string }[] }
        return body.messages.find((message) => message.role === 'system')?.content
      }
      expect(system(0)).toBe(systemPrompt())
      expect(system(1)).toBe(systemPrompt('frontend'))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('sends image parts for DeepSeek V4.1 Flash and keeps them on the next round', async () => {
    const fetchMock = vi.fn()
    fetchMock
      .mockResolvedValueOnce(streamResponse([
        sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'ax', arguments: '{"script":"ls"}' } }] } }] }),
        'data: [DONE]\n\n',
      ]))
      .mockResolvedValueOnce(streamResponse([
        sse({ choices: [{ delta: { content: '图里是测试。' } }] }),
        'data: [DONE]\n\n',
      ]))
    vi.stubGlobal('fetch', fetchMock)
    const image = 'data:image/png;base64,aaaa'
    try {
      await runTurn({
        settings: { ...settings, model: 'deepseek/deepseek-v4.1-flash', contextWindow: 1_000_000 },
        transcript: [],
        user: '看这张图',
        images: ['https://example.com/secret.png', image],
        signal: new AbortController().signal,
        io: emptyIo,
        onUpdate: () => undefined,
      })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      for (const call of fetchMock.mock.calls) {
        const body = JSON.parse(String(call[1]?.body)) as { model: string; messages: { role: string; content: unknown }[] }
        expect(body.model).toBe('deepseek/deepseek-v4.1-flash')
        const user = body.messages.find((message) => message.role === 'user')
        expect(user?.content).toEqual([
          { type: 'text', text: '看这张图' },
          { type: 'image_url', image_url: { url: image } },
        ])
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('tells the model when earlier turns were omitted, and does not store that notice', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      sse({ choices: [{ delta: { content: '好' } }] }),
      'data: [DONE]\n\n',
    ]))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const result = await runTurn({
        settings: { ...settings, contextWindow: 4096 },
        transcript: [
          { role: 'user', content: '旧'.repeat(8000) },
          { role: 'assistant', content: '以前' },
        ],
        user: '现在',
        signal: new AbortController().signal,
        io: emptyIo,
        onUpdate: () => undefined,
      })
      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { messages: { role: string; content: string | null }[] }
      expect(body.messages[0]?.content).toBe(systemPrompt())
      expect(body.messages[1]).toMatchObject({ role: 'system' })
      expect(body.messages[1]?.content).toContain('Earlier conversation was omitted to fit the context window')
      expect(body.messages[1]?.content).toContain('Omitted prefix, rebuilt for this request only.')
      expect(body.messages[1]?.content).toContain(`user: ${'旧'.repeat(80)}…`)
      expect(body.messages[1]?.content).not.toContain('旧'.repeat(81))
      expect(body.messages[1]?.content).not.toContain('以前')
      expect(result.transcript.some((message) => message.role === 'system')).toBe(false)
      expect(JSON.stringify(result.transcript)).not.toContain('Earlier conversation was omitted')
      expect(result.transcript.at(-1)).toMatchObject({ role: 'assistant', content: '好' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('leaves image parts out for a model that does not accept them', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      sse({ choices: [{ delta: { content: '好' } }] }),
      'data: [DONE]\n\n',
    ]))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await runTurn({
        settings,
        transcript: [],
        user: '看这张图',
        images: ['data:image/png;base64,aaaa'],
        signal: new AbortController().signal,
        io: emptyIo,
        onUpdate: () => undefined,
      })
      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { messages: { role: string; content: unknown }[] }
      expect(body.messages.find((message) => message.role === 'user')?.content).toBe('看这张图')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

const emptyIo = {
  list: async () => [],
  listAll: async () => [],
  read: async () => '',
  write: async () => undefined,
  remove: async () => undefined,
  rename: async () => undefined,
  mkdir: async () => undefined,
  exec: async () => ({ code: 0, output: '' }),
}

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}
