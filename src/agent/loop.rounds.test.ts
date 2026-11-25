import { afterEach, describe, expect, it, vi } from 'vitest'
import { ioFor, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { MAX_ROUNDS, resumeTurn, runTurn, stripPauseNote, transcriptBeforePause } from './loop'
import type { Settings } from './openai'
import { TOOL_ROUND_NOTICE_PREFIX, toolRoundNotice } from './rounds'

const settings: Settings = { baseUrl: 'http://model.test/v1', model: 'test', apiKey: '' }

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('tool-round notice in the agent loop', () => {
  it('names each round, pauses at 12, and resets after 继续', async () => {
    let n = 0
    const fetchMock = vi.fn().mockImplementation(async () => {
      const index = n
      n += 1
      if (index < MAX_ROUNDS) return streamResponse(toolCallChunks(`c${index + 1}`, 'pwd'))
      return streamResponse(textChunks('好'))
    })
    vi.stubGlobal('fetch', fetchMock)
    const io = ioFor(new MemoryWorkspace({}))
    const paused = await runTurn({
      settings,
      transcript: [],
      user: 'go',
      signal: new AbortController().signal,
      io,
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ROUNDS)
    expect(paused.stopped).toBe('rounds')
    expect(paused.content).toContain('继续')
    expect(paused.requestsSent).toBe(MAX_ROUNDS)
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      expect(roundNotice(fetchMock.mock.calls[round] ?? [])).toBe(toolRoundNotice({ round, maxRounds: MAX_ROUNDS }))
      expect(roundNotice(fetchMock.mock.calls[round] ?? [])).not.toContain('/')
    }
    expect(roundNotice(fetchMock.mock.calls[MAX_ROUNDS - 1] ?? [])).toContain('This is the last tool round in this stretch.')
    expect(roundNotice(fetchMock.mock.calls[0] ?? [])).not.toContain('Finish in this reply')
    expect(JSON.stringify(paused.transcript)).not.toContain(TOOL_ROUND_NOTICE_PREFIX)
    expect(paused.transcript.some((message) => message.role === 'system')).toBe(false)

    const resumed = await resumeTurn({
      settings,
      transcript: transcriptBeforePause(paused.transcript),
      mode: 'default',
      content: stripPauseNote(paused.content),
      tools: paused.tools,
      requestsSent: paused.requestsSent,
      signal: new AbortController().signal,
      io,
      onUpdate: () => undefined,
    })
    expect(resumed.content).toBe('好')
    expect(resumed.stopped).toBeUndefined()
    expect(resumed.tools).toHaveLength(MAX_ROUNDS)
    expect(roundNotice(fetchMock.mock.calls[MAX_ROUNDS] ?? [])).toBe(toolRoundNotice({ round: 0, maxRounds: MAX_ROUNDS }))
    expect(roundNotice(fetchMock.mock.calls[MAX_ROUNDS] ?? [])).not.toContain('last tool round')
    const continued = sentMessages(fetchMock.mock.calls[MAX_ROUNDS] ?? [])
    expect(continued.at(-1)?.role).toBe('tool')
    expect(JSON.stringify(continued)).not.toContain('轮工具后暂停')
    expect(JSON.stringify(resumed.transcript)).not.toContain(TOOL_ROUND_NOTICE_PREFIX)
  })

  it('still pauses at 12 when tools keep coming, and the request cap uses a different count', async () => {
    let n = 0
    const fetchMock = vi.fn().mockImplementation(async () => {
      n += 1
      return streamResponse(toolCallChunks(`c${n}`, 'pwd'))
    })
    vi.stubGlobal('fetch', fetchMock)
    const paused = await runTurn({
      settings: { ...settings, maxRequests: 40 },
      transcript: [],
      user: 'go',
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(paused.stopped).toBe('rounds')
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ROUNDS)
    const first = sentMessages(fetchMock.mock.calls[0] ?? [])
    const last = sentMessages(fetchMock.mock.calls[MAX_ROUNDS - 1] ?? [])
    expect(systemText(first, TOOL_ROUND_NOTICE_PREFIX)).toBe(toolRoundNotice({ round: 0 }))
    expect(systemText(first, 'Current budget')).toContain('This is request 1 of 40, so 39 further completions may follow.')
    expect(systemText(last, TOOL_ROUND_NOTICE_PREFIX)).toContain('This is the last tool round in this stretch.')
    expect(systemText(last, 'Current budget')).toContain(`This is request ${MAX_ROUNDS} of 40, so ${40 - MAX_ROUNDS} further completions may follow.`)
    expect(JSON.stringify(paused.transcript)).not.toContain(TOOL_ROUND_NOTICE_PREFIX)
    expect(JSON.stringify(paused.transcript)).not.toContain('Current budget')

    const resumed = await resumeTurn({
      settings: { ...settings, maxRequests: 40 },
      transcript: transcriptBeforePause(paused.transcript),
      mode: 'default',
      content: stripPauseNote(paused.content),
      tools: paused.tools,
      requestsSent: paused.requestsSent,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(resumed.stopped).toBe('rounds')
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ROUNDS * 2)
    const again = sentMessages(fetchMock.mock.calls[MAX_ROUNDS] ?? [])
    expect(systemText(again, TOOL_ROUND_NOTICE_PREFIX)).toBe(toolRoundNotice({ round: 0 }))
    expect(systemText(again, 'Current budget')).toContain(`This is request ${MAX_ROUNDS + 1} of 40`)
    expect(JSON.stringify(resumed.transcript)).not.toContain(TOOL_ROUND_NOTICE_PREFIX)
  })

  it('attaches the notice when no request or token cap is set', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: { ...settings, maxRequests: 0, maxSessionTokens: 0 },
      transcript: [],
      user: '继续',
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(result.content).toBe('好')
    expect(result.stopped).toBeUndefined()
    const messages = sentMessages(fetchMock.mock.calls[0] ?? [])
    expect(systemText(messages, TOOL_ROUND_NOTICE_PREFIX)).toBe(toolRoundNotice())
    expect(messages.some((message) => message.role === 'system' && String(message.content).startsWith('Current budget'))).toBe(false)
    expect(JSON.stringify(result.transcript)).not.toContain(TOOL_ROUND_NOTICE_PREFIX)
  })
})

function sentMessages(call: unknown[]): { role: string; content?: unknown }[] {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content?: unknown }[] }
  return body.messages
}

function roundNotice(call: unknown[]): string {
  return systemText(sentMessages(call), TOOL_ROUND_NOTICE_PREFIX)
}

function systemText(messages: { role: string; content?: unknown }[], prefix: string): string {
  const notice = messages.find((message) => message.role === 'system' && String(message.content).startsWith(prefix))
  return String(notice?.content ?? '')
}
