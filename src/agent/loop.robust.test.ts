import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ioFor, sse, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { budgetStopMessage } from './budget'
import { MAX_ROUNDS, runTurn, stripPauseNote, stripRoundsPause, transcriptBeforePause, transcriptBeforeRoundsPause } from './loop'
import { retryPolicy, type Settings } from './openai'

const settings: Settings = { baseUrl: 'http://model.test/v1', model: 'test', apiKey: '' }

beforeEach(() => {
  retryPolicy.baseMs = 1
})
afterEach(() => {
  vi.unstubAllGlobals()
  retryPolicy.baseMs = 700
})

async function turn(workspace: MemoryWorkspace, signal = new AbortController().signal) {
  return runTurn({ settings, transcript: [], user: 'go', signal, io: ioFor(workspace), onUpdate: () => undefined })
}

describe('agent loop robustness', () => {
  it('keeps edits from earlier rounds when a later request fails', async () => {
    const workspace = new MemoryWorkspace({})
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'write a.txt\nhi\n.')))
      .mockResolvedValue(new Response('{"error":{"message":"quota"}}', { status: 402 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await turn(workspace)
    expect(result.error).toBeDefined()
    expect(result.edits.map((edit) => edit.path)).toEqual(['a.txt'])
    expect(result.edits[0]?.created).toBe(true)
    expect(result.tools[0]?.edits?.[0]?.path).toBe('a.txt')
    expect(await workspace.read('a.txt')).toBe('hi\n')
  })

  it('returns what was done when the user stops mid-turn, instead of throwing it away', async () => {
    const workspace = new MemoryWorkspace({})
    const controller = new AbortController()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'write a.txt\nhi\n.')))
      .mockImplementationOnce(async () => {
        controller.abort()
        throw new DOMException('aborted', 'AbortError')
      })
    vi.stubGlobal('fetch', fetchMock)
    const result = await turn(workspace, controller.signal)
    expect(result.stopped).toBe('aborted')
    expect(result.error).toBeUndefined()
    expect(result.edits).toHaveLength(1)
  })

  it('kills an in-flight ps when the user stops and does not start the next tool', async () => {
    const workspace = new MemoryWorkspace({})
    const controller = new AbortController()
    const commands: string[] = []
    const two = [
      sse({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'a', function: { name: 'ax', arguments: JSON.stringify({ script: 'ps sleep 30' }) } },
                { index: 1, id: 'b', function: { name: 'ax', arguments: JSON.stringify({ script: 'write x.txt\n1\n.' }) } },
              ],
            },
          },
        ],
      }),
      'data: [DONE]\n\n',
    ]
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(two))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript: [],
      user: 'go',
      signal: controller.signal,
      io: {
        ...ioFor(workspace),
        exec: (command, signal) => {
          commands.push(command)
          return new Promise((resolve) => {
            const finish = () => resolve({ code: 1, output: 'aborted' })
            if (signal.aborted) {
              finish()
              return
            }
            signal.addEventListener('abort', finish, { once: true })
            controller.abort()
          })
        },
      },
      onUpdate: () => undefined,
    })
    expect(commands).toEqual(['sleep 30'])
    expect(result.stopped).toBe('aborted')
    expect(result.tools[0]?.output).toContain('aborted')
    expect(result.tools[0]?.status).toBe('error')
    expect(result.tools[1]?.status).toBe('error')
    expect(result.tools[1]?.output).toContain('aborted')
    await expect(workspace.read('x.txt')).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('answers every tool call even if the user stops between two calls', async () => {
    const workspace = new MemoryWorkspace({})
    const controller = new AbortController()
    const two = [
      sse({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: 'a', function: { name: 'ax', arguments: JSON.stringify({ script: 'pwd' }) } },
                { index: 1, id: 'b', function: { name: 'ax', arguments: JSON.stringify({ script: 'write x.txt\n1\n.' }) } },
              ],
            },
          },
        ],
      }),
      'data: [DONE]\n\n',
    ]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(streamResponse(two)))
    const result = await runTurn({
      settings,
      transcript: [],
      user: 'go',
      signal: controller.signal,
      io: ioFor(workspace),
      onUpdate: ({ tools }) => {
        if (tools.length === 1 && tools[0]?.status === 'ok') controller.abort()
      },
    })
    const answered = result.transcript.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)
    expect(answered).toEqual(['a', 'b'])
    expect(result.tools[1]?.status).toBe('error')
    await expect(workspace.read('x.txt')).rejects.toThrow()
  })

  it('gives calls without an id a unique one so the next request is valid', async () => {
    const workspace = new MemoryWorkspace({})
    const noId = (script: string) => [
      sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'ax', arguments: JSON.stringify({ script }) } }] } }] }),
      'data: [DONE]\n\n',
    ]
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(streamResponse(noId('pwd')))
      .mockResolvedValueOnce(streamResponse(noId('pwd')))
      .mockResolvedValueOnce(streamResponse(textChunks('done')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await turn(workspace)
    const ids = result.tools.map((tool) => tool.id)
    expect(new Set(ids).size).toBe(2)
    const assistantCalls = result.transcript.flatMap((message) => message.tool_calls ?? []).map((call) => call.id)
    expect(assistantCalls).toEqual(ids)
    expect(result.transcript.filter((message) => message.role === 'tool').map((message) => message.tool_call_id)).toEqual(ids)
    expect(result.content).toBe('done')
  })

  it('says so when it runs out of rounds, and keeps the transcript valid', async () => {
    const workspace = new MemoryWorkspace({})
    const fetchMock = vi.fn().mockImplementation(async () => streamResponse(toolCallChunks(`c${Math.random()}`, 'pwd')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await turn(workspace)
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ROUNDS)
    expect(result.stopped).toBe('rounds')
    expect(result.content).toContain('继续')
    expect(result.requestsSent).toBe(MAX_ROUNDS)
    expect(result.transcript.at(-1)).toMatchObject({ role: 'assistant' })
    const continued = transcriptBeforeRoundsPause(result.transcript)
    expect(continued).toHaveLength(result.transcript.length - 1)
    expect(continued.at(-1)?.role).toBe('tool')
    expect(JSON.stringify(continued)).not.toContain('轮工具后暂停')
    expect(stripRoundsPause(result.content)).not.toContain('轮工具后暂停')
  })

  it('drops only the trailing pause note so the next completion starts at the tool results', () => {
    const note = '已连续调用 12 轮工具后暂停。已完成的修改都保留着；回复“继续”可以接着做。'
    const transcript = [
      { role: 'user' as const, content: 'go' },
      { role: 'assistant' as const, content: '先看', tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'ax', arguments: '{}' } }] },
      { role: 'tool' as const, tool_call_id: 'c1', content: 'ok' },
      { role: 'assistant' as const, content: `先看\n\n${note}` },
    ]
    expect(transcriptBeforeRoundsPause(transcript).map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])
    expect(stripRoundsPause(`先看\n\n${note}`)).toBe('先看')
    expect(stripRoundsPause(note)).toBe('')
    expect(transcriptBeforeRoundsPause(transcript.slice(0, 3))).toHaveLength(3)
  })

  it('drops a trailing budget stop the same way, and keeps the tool result', () => {
    const request = budgetStopMessage({ ok: false, requests: true, tokens: false }, { maxRequests: 1 })
    const tokens = budgetStopMessage({ ok: false, requests: false, tokens: true }, { maxSessionTokens: 8000 })
    const rounds = '已连续调用 12 轮工具后暂停。已完成的修改都保留着；回复“继续”可以接着做。'
    const toolCall = { id: 'c1', type: 'function' as const, function: { name: 'ax', arguments: '{}' } }
    for (const note of [request, tokens]) {
      const transcript = [
        { role: 'user' as const, content: 'go' },
        { role: 'assistant' as const, content: '先看', tool_calls: [toolCall] },
        { role: 'tool' as const, tool_call_id: 'c1', content: 'ok' },
        { role: 'assistant' as const, content: `先看\n\n${note}` },
      ]
      expect(transcriptBeforePause(transcript).map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])
      expect(transcriptBeforeRoundsPause(transcript).map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])
      expect(stripPauseNote(`先看\n\n${note}`)).toBe('先看')
      expect(stripRoundsPause(`先看\n\n${note}`)).toBe('先看')
      expect(stripPauseNote(note)).toBe('')
      expect(JSON.stringify(transcriptBeforePause(transcript))).not.toContain('不会自己再请求')
    }
    const kept = [
      { role: 'user' as const, content: 'go' },
      { role: 'assistant' as const, content: `先看\n\n${request}`, tool_calls: [toolCall] },
      { role: 'tool' as const, tool_call_id: 'c1', content: 'ok' },
    ]
    expect(transcriptBeforePause(kept)).toHaveLength(3)
    expect(stripPauseNote('先看')).toBe('先看')
    expect(stripPauseNote(`先看 ${request} 然后写完`)).toBe(`先看 ${request} 然后写完`)
    const stacked = [
      { role: 'user' as const, content: 'go' },
      { role: 'assistant' as const, content: '先看', tool_calls: [toolCall] },
      { role: 'tool' as const, tool_call_id: 'c1', content: 'ok' },
      { role: 'assistant' as const, content: rounds },
      { role: 'assistant' as const, content: `先看\n\n${rounds}\n\n${request}` },
    ]
    expect(transcriptBeforePause(stacked).map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])
    expect(stripPauseNote(`先看\n\n${rounds}\n\n${request}`)).toBe('先看')
    expect(stripRoundsPause(`先看\n\n${rounds}`)).toBe('先看')
  })

  it('reports unknown tools back to the model', async () => {
    const workspace = new MemoryWorkspace({})
    const bogus = [
      sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'bash', arguments: '{}' } }] } }] }),
      'data: [DONE]\n\n',
    ]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(streamResponse(bogus)).mockResolvedValueOnce(streamResponse(textChunks('ok'))))
    const result = await turn(workspace)
    expect(result.tools[0]?.output).toContain('unknown tool bash')
    expect(result.tools[0]?.status).toBe('error')
  })
})
