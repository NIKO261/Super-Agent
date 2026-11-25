import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VerificationState } from '../model/verification'
import { ioFor, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { resumeTurn, runTurn } from './loop'
import type { Settings } from './openai'
import { systemPrompt } from './prompt'
import { toolRoundNotice } from './rounds'
import { UNSAVED_NOTICE_PREFIX, unsavedNotice } from './unsaved'

const settings: Settings = { baseUrl: 'http://model.test/v1', model: 'test', apiKey: '' }
const secret = 'sk-live-SECRET draft text'

const passed: VerificationState = {
  editEpoch: 1,
  lastCommand: { command: 'npm test', code: 0, outputExcerpt: secret, at: 1, disposition: 'ran' },
  lastTest: { command: 'npm test', code: 0, outputExcerpt: secret, at: 1, disposition: 'ran', fresh: true },
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('unsaved buffers on the model request', () => {
  it('attaches the current paths and does not store the notice', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'pwd')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: { ...settings, maxRequests: 4 },
      transcript: [],
      user: '现在',
      verification: passed,
      unsavedPaths: ['src/a.js'],
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    fetchMock.mock.calls.forEach((call, round) => {
      const messages = sent(call)
      expect(messages[0]?.content).toBe(systemPrompt())
      const notice = systemText(messages, UNSAVED_NOTICE_PREFIX)
      expect(notice).toBe(unsavedNotice(['src/a.js']))
      expect(notice).toContain('src/a.js')
      expect(notice).toContain('copy-overwrite')
      expect(notice).toContain('Do not assume these files match disk.')
      expect(notice).not.toContain(secret)
      expect(notice).not.toContain('npm test')
      expect(systemText(messages, 'Current verification evidence')).toContain('passed with exit 0')
      expect(systemText(messages, 'Current tool-round budget')).toBe(toolRoundNotice({ round }))
      expect(systemText(messages, 'Current budget')).toContain(`This is request ${round + 1} of 4`)
    })
    expect(result.transcript.some((message) => message.role === 'system')).toBe(false)
    expect(JSON.stringify(result.transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(JSON.stringify(result.transcript)).not.toContain(secret)
    expect(result.content).toBe('好')
  })

  it('omits the notice when there are no dirty paths', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript: [],
      user: '现在',
      unsavedPaths: [],
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    const messages = sent(fetchMock.mock.calls[0] ?? [])
    expect(messages.some((message) => String(message.content).startsWith(UNSAVED_NOTICE_PREFIX))).toBe(false)
    expect(JSON.stringify(result.transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(result.content).toBe('好')
  })

  it('reads the dirty set again before every later request in the turn', async () => {
    const sets = [['src/a.js'], ['src/b.js'], []]
    let step = 0
    const fetchMock = vi.fn().mockImplementation(async () => {
      const index = step
      step += 1
      if (index < sets.length - 1) return streamResponse(toolCallChunks(`c${index + 1}`, 'pwd'))
      return streamResponse(textChunks('好'))
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript: [],
      user: '现在',
      unsavedPaths: ['src/stale.js'],
      currentUnsavedPaths: () => sets[step] ?? [],
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(sets.length)
    expect(systemText(sent(fetchMock.mock.calls[0] ?? []), UNSAVED_NOTICE_PREFIX)).toBe(unsavedNotice(['src/a.js']))
    expect(systemText(sent(fetchMock.mock.calls[1] ?? []), UNSAVED_NOTICE_PREFIX)).toBe(unsavedNotice(['src/b.js']))
    expect(systemText(sent(fetchMock.mock.calls[1] ?? []), UNSAVED_NOTICE_PREFIX)).not.toContain('src/a.js')
    expect(systemText(sent(fetchMock.mock.calls[2] ?? []), UNSAVED_NOTICE_PREFIX)).toBe('')
    expect(JSON.stringify(sent(fetchMock.mock.calls[2] ?? []))).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(JSON.stringify(result.transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(JSON.stringify(result.transcript)).not.toContain('src/stale.js')
    expect(result.content).toBe('好')
  })

  it('uses the paths at resume time, then the next dirty set on the following round', async () => {
    let live = ['src/now.js']
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (fetchMock.mock.calls.length === 1) {
        live = ['src/later.js']
        return streamResponse(toolCallChunks('c2', 'pwd'))
      }
      return streamResponse(textChunks('好'))
    })
    vi.stubGlobal('fetch', fetchMock)
    const transcript = [{ role: 'user' as const, content: '你好' }]
    const result = await resumeTurn({
      settings,
      transcript,
      mode: 'default',
      requestsSent: 1,
      unsavedPaths: ['src/from-the-original-turn.js'],
      currentUnsavedPaths: () => live,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(systemText(sent(fetchMock.mock.calls[0] ?? []), UNSAVED_NOTICE_PREFIX)).toBe(unsavedNotice(['src/now.js']))
    expect(systemText(sent(fetchMock.mock.calls[0] ?? []), UNSAVED_NOTICE_PREFIX)).not.toContain('src/from-the-original-turn.js')
    expect(systemText(sent(fetchMock.mock.calls[1] ?? []), UNSAVED_NOTICE_PREFIX)).toBe(unsavedNotice(['src/later.js']))
    expect(systemText(sent(fetchMock.mock.calls[1] ?? []), UNSAVED_NOTICE_PREFIX)).not.toContain('src/now.js')
    expect(JSON.stringify(transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(JSON.stringify(result.transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(result.content).toBe('好')
  })

  it('keeps the snapshot when no getter is given, and falls back to it when the getter throws', async () => {
    let live = ['src/live.js']
    const fetchMock = vi.fn().mockImplementation(async () => {
      live = ['src/changed.js']
      if (fetchMock.mock.calls.length < 2) return streamResponse(toolCallChunks('c1', 'pwd'))
      return streamResponse(textChunks('好'))
    })
    vi.stubGlobal('fetch', fetchMock)
    const held = await runTurn({
      settings,
      transcript: [],
      user: '现在',
      unsavedPaths: ['src/snap.js'],
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(live).toEqual(['src/changed.js'])
    for (const call of fetchMock.mock.calls) {
      expect(systemText(sent(call), UNSAVED_NOTICE_PREFIX)).toBe(unsavedNotice(['src/snap.js']))
    }
    expect(JSON.stringify(held.transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)

    let calls = 0
    fetchMock.mockReset()
    fetchMock
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c2', 'pwd')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    const result = await resumeTurn({
      settings,
      transcript: [{ role: 'user', content: '你好' }],
      mode: 'default',
      requestsSent: 1,
      unsavedPaths: ['src/snap.js'],
      currentUnsavedPaths: () => {
        calls += 1
        if (calls > 1) throw new Error('buffer read failed')
        return ['src/fresh.js']
      },
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(calls).toBe(2)
    expect(systemText(sent(fetchMock.mock.calls[0] ?? []), UNSAVED_NOTICE_PREFIX)).toBe(unsavedNotice(['src/fresh.js']))
    expect(systemText(sent(fetchMock.mock.calls[1] ?? []), UNSAVED_NOTICE_PREFIX)).toBe(unsavedNotice(['src/snap.js']))
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('好')
    expect(JSON.stringify(result.transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(JSON.stringify(result.transcript)).not.toContain('buffer read failed')
  })
})

function sent(call: unknown[]): { role: string; content?: unknown }[] {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content?: unknown }[] }
  return body.messages
}

function systemText(messages: { role: string; content?: unknown }[], prefix: string): string {
  const notice = messages.find((message) => message.role === 'system' && String(message.content).startsWith(prefix))
  return String(notice?.content ?? '')
}
