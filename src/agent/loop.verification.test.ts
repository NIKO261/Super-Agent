import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VerificationState } from '../model/verification'
import { ioFor, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { resumeTurn, runTurn } from './loop'
import type { Settings } from './openai'
import { systemPrompt } from './prompt'
import { buildRequestPreview } from './preview'

const settings: Settings = { baseUrl: 'http://model.test/v1', model: 'test', apiKey: '' }
const leak = 'LEAK data:image/png;base64,AAAA secret-output'

const passed: VerificationState = {
  editEpoch: 1,
  lastCommand: { command: 'npm test', code: 0, outputExcerpt: leak, at: 1, disposition: 'ran' },
  lastTest: { command: 'npm test', code: 0, outputExcerpt: leak, at: 1, disposition: 'ran', fresh: true },
}

const aborted: VerificationState = {
  editEpoch: 2,
  lastCommand: { command: 'cargo test', code: 1, outputExcerpt: leak, at: 2, disposition: 'aborted' },
  lastTest: null,
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('verification evidence on the model request', () => {
  it('attaches the evidence on each request and does not store the notice', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'ls')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript: [],
      user: '现在',
      verification: passed,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const call of fetchMock.mock.calls) {
      const messages = sent(call)
      expect(messages[0]?.content).toBe(systemPrompt())
      expect(String(messages[1]?.content)).toContain('Current verification evidence')
      expect(String(messages[1]?.content)).toContain('the test command "npm test" passed with exit 0')
      expect(String(messages[1]?.content)).not.toContain('secret-output')
      expect(String(messages[1]?.content)).not.toContain('base64')
    }
    expect(result.transcript.some((message) => message.role === 'system')).toBe(false)
    expect(JSON.stringify(result.transcript)).not.toContain('Current verification evidence')
    expect(JSON.stringify(result.transcript)).not.toContain('secret-output')
    expect(result.content).toBe('好')
  })

  it('puts verification after an omission notice, and still drops neither from the transcript', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: { ...settings, contextWindow: 4096 },
      transcript: [
        { role: 'user', content: '旧'.repeat(8000) },
        { role: 'assistant', content: '以前' },
      ],
      user: '现在',
      verification: passed,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    const messages = sent(fetchMock.mock.calls[0] ?? [])
    expect(messages[0]?.content).toBe(systemPrompt())
    expect(String(messages[1]?.content)).toContain('Earlier conversation was omitted to fit the context window')
    expect(String(messages[1]?.content)).not.toContain('旧')
    expect(String(messages[2]?.content)).toContain('Current verification evidence')
    expect(String(messages[2]?.content)).toContain('npm test')
    expect(messages.at(-1)?.content).toBe('现在')
    expect(JSON.stringify(result.transcript)).not.toContain('Earlier conversation was omitted')
    expect(JSON.stringify(result.transcript)).not.toContain('Current verification evidence')
  })

  it('resumeTurn sends the verification it was given', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const transcript = [{ role: 'user' as const, content: '你好' }]
    const io = ioFor(new MemoryWorkspace({}))
    await resumeTurn({
      settings,
      transcript,
      mode: 'default',
      verification: passed,
      signal: new AbortController().signal,
      io,
      onUpdate: () => undefined,
    })
    await resumeTurn({
      settings,
      transcript,
      mode: 'default',
      verification: aborted,
      signal: new AbortController().signal,
      io,
      onUpdate: () => undefined,
    })
    const first = String(sent(fetchMock.mock.calls[0] ?? [])[1]?.content)
    const second = String(sent(fetchMock.mock.calls[1] ?? [])[1]?.content)
    expect(first).toContain('this test command passed')
    expect(second).toContain('was aborted and did not complete')
    expect(second).toContain('This is not test evidence.')
    expect(second).not.toContain('this test command passed')
    expect(second).not.toContain('base64')
  })

  it('counts the verification notice in the loop budget on top of the budget notice', async () => {
    const cap = 80_000
    const shared = {
      transcript: [] as [],
      user: 'go',
      model: 'test',
      contextWindow: 32_768,
      maxSessionTokens: cap,
      requestsSent: 0,
    }
    let sessionTokens = 0
    let bare = buildRequestPreview({ ...shared, sessionTokens })
    let evidence = buildRequestPreview({ ...shared, sessionTokens, verification: passed })
    expect(evidence.estimatedTokens).toBeGreaterThan(bare.estimatedTokens)
    sessionTokens = cap - evidence.estimatedTokens
    for (let attempt = 0; attempt < 4; attempt += 1) {
      bare = buildRequestPreview({ ...shared, sessionTokens })
      evidence = buildRequestPreview({ ...shared, sessionTokens, verification: passed })
      if (sessionTokens + evidence.estimatedTokens >= cap && sessionTokens + bare.estimatedTokens < cap) break
      sessionTokens = cap - evidence.estimatedTokens
    }
    expect(sessionTokens + evidence.estimatedTokens).toBeGreaterThanOrEqual(cap)
    expect(sessionTokens + bare.estimatedTokens).toBeLessThan(cap)

    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const io = ioFor(new MemoryWorkspace({}))
    const allowed = await runTurn({
      settings: { ...settings, maxSessionTokens: cap },
      transcript: [],
      user: 'go',
      sessionTokens,
      signal: new AbortController().signal,
      io,
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(allowed.stopped).toBeUndefined()
    expect(JSON.stringify(sent(fetchMock.mock.calls[0] ?? []))).toContain('Current budget')
    expect(JSON.stringify(sent(fetchMock.mock.calls[0] ?? []))).not.toContain('Current verification evidence')
    expect(JSON.stringify(allowed.transcript)).not.toContain('Current budget')
    const blocked = await runTurn({
      settings: { ...settings, maxSessionTokens: cap },
      transcript: [],
      user: 'go',
      sessionTokens,
      verification: passed,
      signal: new AbortController().signal,
      io,
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(blocked.stopped).toBe('budget')
    expect(blocked.content).toContain('暂停')
    expect(JSON.stringify(blocked.transcript)).not.toContain('Current verification evidence')
    expect(JSON.stringify(blocked.transcript)).not.toContain('Current budget')
  })
})

function sent(call: unknown[]): { role: string; content?: unknown }[] {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content?: unknown }[] }
  return body.messages
}
