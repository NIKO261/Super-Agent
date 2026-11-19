import { afterEach, describe, expect, it, vi } from 'vitest'
import { ioFor, sse, streamResponse, textChunks } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { runTurn } from './loop'
import type { Settings } from './openai'
import { buildRequestPreview } from './preview'

const settings: Settings = { baseUrl: 'http://model.test/v1', model: 'test', apiKey: '' }

afterEach(() => {
  vi.unstubAllGlobals()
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
    expect(result.content).not.toContain('继续')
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
    const preview = buildRequestPreview({ transcript: [], user: 'go', model: 'test', contextWindow: 32_768 })
    const script = 'write a.txt\nhi\n.'
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      sse({
        choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'ax', arguments: JSON.stringify({ script }) } }] } }],
        usage: { prompt_tokens: preview.estimatedTokens, completion_tokens: 400 },
      }),
      'data: [DONE]\n\n',
    ]))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: { ...settings, maxRequests: 1, maxSessionTokens: preview.estimatedTokens + 100 },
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
    expect(result.content).not.toContain('继续')
  })
})
