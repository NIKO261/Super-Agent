import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VerificationState } from '../model/verification'
import { ioFor, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { resumeTurn, runTurn } from './loop'
import type { Settings } from './openai'
import { systemPrompt } from './prompt'
import { buildRequestPreview } from './preview'
import { UNSAVED_PATH_LIMIT } from './unsaved'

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

const failed: VerificationState = {
  editEpoch: 3,
  lastCommand: { command: 'npm test', code: 1, outputExcerpt: leak, at: 3, disposition: 'ran' },
  lastTest: { command: 'npm test', code: 1, outputExcerpt: leak, at: 3, disposition: 'ran', fresh: true },
}

const stale: VerificationState = {
  editEpoch: 4,
  lastCommand: { command: 'npm test', code: 0, outputExcerpt: leak, at: 4, disposition: 'ran' },
  lastTest: { command: 'npm test', code: 0, outputExcerpt: leak, at: 4, disposition: 'ran', fresh: false },
}

const echoed: VerificationState = {
  editEpoch: 5,
  lastCommand: { command: 'echo hi', code: 0, outputExcerpt: leak, at: 5, disposition: 'ran' },
  lastTest: null,
}

const rejected: VerificationState = {
  editEpoch: 6,
  lastCommand: { command: 'npm test', code: 1, outputExcerpt: leak, at: 6, disposition: 'rejected' },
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
      expect(String(messages[1]?.content)).not.toContain('Incomplete output clip')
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
    expect(String(messages[1]?.content)).toContain('Omitted prefix, rebuilt for this request only.')
    expect(String(messages[1]?.content)).toContain(`user: ${'旧'.repeat(80)}…`)
    expect(String(messages[1]?.content)).not.toContain('旧'.repeat(81))
    expect(String(messages[1]?.content)).not.toContain('以前')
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

  it('reads verification again before every later request in the turn', async () => {
    const states: Array<VerificationState | null> = [failed, stale, echoed, rejected, aborted, null]
    let step = 0
    const fetchMock = vi.fn().mockImplementation(async () => {
      const index = step
      step += 1
      if (index < states.length - 1) return streamResponse(toolCallChunks(`c${index + 1}`, 'pwd'))
      return streamResponse(textChunks('好'))
    })
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript: [],
      user: '现在',
      verification: passed,
      currentVerification: () => states[step] ?? null,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(states.length)
    const notices = fetchMock.mock.calls.map((call) => noticeOf(call))
    expect(notices[0]).toContain('failed with exit 1')
    expect(notices[0]).not.toContain('passed with exit 0')
    expect(notices[0]).toContain('Incomplete output clip, not the full log (exit code is the only verdict):')
    expect(notices[0]).toContain('LEAK [data] secret-output')
    expect(notices[0]).not.toContain(leak)
    expect(notices[0]).not.toContain('base64')
    expect(notices[1]).toContain('previously exited 0')
    expect(notices[1]).toContain('does not prove the current files')
    expect(notices[1]).toContain('Unsaved editor buffers may be listed in the separate unsaved notice.')
    const staleLine = notices[1].split('\n').find((line) => line.startsWith('Current verification evidence')) ?? ''
    expect(staleLine).not.toContain('# +')
    expect(staleLine).not.toContain('src/')
    expect(notices[2]).toContain('the command "echo hi" exited 0')
    expect(notices[2]).toContain('is not a test command')
    expect(notices[3]).toContain('was rejected and did not complete')
    expect(notices[3]).not.toContain('failed with exit')
    expect(notices[4]).toContain('was aborted and did not complete')
    expect(notices[4]).toContain('This is not test evidence.')
    expect(notices[5]).not.toContain('Current verification evidence')
    for (const notice of notices.slice(1)) {
      expect(notice).not.toContain('secret-output')
      expect(notice).not.toContain('Incomplete output clip')
      expect(notice).not.toContain('base64')
      expect(notice).not.toContain(leak)
    }
    expect(result.error).toBeUndefined()
    expect(result.stopped).toBeUndefined()
    expect(result.content).toBe('好')
    expect(result.transcript.some((message) => message.role === 'system')).toBe(false)
    expect(JSON.stringify(result.transcript)).not.toContain('Current verification evidence')
  })

  it('names stale paths on the request, caps them, and does not store the notice', async () => {
    const many = Array.from({ length: UNSAVED_PATH_LIMIT + 1 }, (_, index) => `p${String(index).padStart(2, '0')}.ts`)
    const hidden = many.length - UNSAVED_PATH_LIMIT
    const tail = Math.ceil(UNSAVED_PATH_LIMIT / 2)
    const head = UNSAVED_PATH_LIMIT - tail
    const withPaths: VerificationState = {
      editEpoch: 4,
      lastCommand: { command: 'npm test', code: 0, outputExcerpt: 'FILE BODY secret-output', at: 4, disposition: 'ran' },
      lastTest: {
        command: 'npm test',
        code: 0,
        outputExcerpt: 'FILE BODY secret-output',
        at: 4,
        disposition: 'ran',
        fresh: false,
        stalePaths: [...many].reverse(),
      },
    }
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript: [],
      user: '现在',
      verification: withPaths,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    const notice = noticeOf(fetchMock.mock.calls[0] ?? [])
    expect(notice).toContain('previously exited 0')
    expect(notice).toContain('does not prove the current files')
    const lines = notice.split('\n')
    const start = lines.indexOf(many[0]!)
    expect(lines.slice(start, start + head)).toEqual(many.slice(0, head))
    expect(lines[start + head]).toBe(`# +${hidden}`)
    expect(lines.slice(start + head + 1, start + head + 1 + tail)).toEqual(many.slice(many.length - tail))
    expect(notice).toContain('The # +N line counts paths left out of this list.')
    expect(notice).not.toContain(many[head]!)
    expect(notice).not.toContain('FILE BODY')
    expect(notice).not.toContain('secret-output')
    expect(notice).not.toContain('Unsaved editor buffers may be listed')
    expect(JSON.stringify(result.transcript)).not.toContain('Current verification evidence')
    expect(JSON.stringify(result.transcript)).not.toContain('# +')
    expect(JSON.stringify(result.transcript)).not.toContain(many[0])
    expect(JSON.stringify(result.transcript)).not.toContain('FILE BODY')
    expect(result.content).toBe('好')
  })

  it('omits a stale command failure clip and does not store the notice', async () => {
    const staleCommand: VerificationState = {
      editEpoch: 5,
      lastCommand: {
        command: 'cargo build',
        code: 1,
        outputExcerpt: 'error[E0425]: missing FILE BODY secret-output',
        at: 5,
        disposition: 'ran',
        fresh: false,
        stalePaths: ['src/main.rs', 'src/lib.rs'],
      },
      lastTest: null,
    }
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript: [],
      user: '现在',
      verification: staleCommand,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    const notice = noticeOf(fetchMock.mock.calls[0] ?? [])
    expect(notice).toContain('the command "cargo build" previously exited 1')
    expect(notice).toContain('does not prove the current files')
    expect(notice).toContain('src/lib.rs\nsrc/main.rs')
    expect(notice).not.toContain('Incomplete output clip')
    expect(notice).not.toContain('FILE BODY')
    expect(notice).not.toContain('error[E0425]')
    expect(notice).not.toContain('secret-output')
    expect(JSON.stringify(result.transcript)).not.toContain('Current verification evidence')
    expect(JSON.stringify(result.transcript)).not.toContain('src/main.rs')
    expect(JSON.stringify(result.transcript)).not.toContain('FILE BODY')
    expect(result.content).toBe('好')
  })

  it('reads updated evidence on later rounds of a retry', async () => {
    let live: VerificationState | null = passed
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (fetchMock.mock.calls.length === 1) {
        live = failed
        return streamResponse(toolCallChunks('c2', 'pwd'))
      }
      return streamResponse(textChunks('好'))
    })
    vi.stubGlobal('fetch', fetchMock)
    const transcript = [
      { role: 'user' as const, content: '你好' },
      {
        role: 'assistant' as const,
        content: null,
        tool_calls: [{ id: 'c0', type: 'function' as const, function: { name: 'ax', arguments: '{"script":"pwd"}' } }],
      },
      { role: 'tool' as const, tool_call_id: 'c0', content: 'ok' },
    ]
    const result = await resumeTurn({
      settings,
      transcript,
      mode: 'default',
      requestsSent: 1,
      content: '',
      tools: [{ id: 'c0', script: 'pwd', output: 'ok', status: 'ok' }],
      verification: passed,
      currentVerification: () => live,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(noticeOf(fetchMock.mock.calls[0] ?? [])).toContain('passed with exit 0')
    const second = noticeOf(fetchMock.mock.calls[1] ?? [])
    expect(second).toContain('failed with exit 1')
    expect(second).not.toContain('passed with exit 0')
    expect(second).toContain('Incomplete output clip, not the full log (exit code is the only verdict):')
    expect(second).toContain('LEAK [data] secret-output')
    expect(second).not.toContain('base64')
    expect(second).not.toContain(leak)
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('好')
    expect(result.tools).toHaveLength(2)
    expect(result.tools[0]?.id).toBe('c0')
    expect(result.transcript.filter((message) => message.role === 'user')).toHaveLength(1)
    expect(JSON.stringify(transcript)).not.toContain('Current verification evidence')
    expect(JSON.stringify(result.transcript)).not.toContain('Current verification evidence')
    expect(JSON.stringify(result.transcript)).not.toContain('Incomplete output clip')
    expect(JSON.stringify(result.transcript)).not.toContain(leak)
  })

  it('keeps the passed snapshot when no getter is given', async () => {
    let live: VerificationState | null = failed
    const fetchMock = vi.fn().mockImplementation(async () => {
      live = null
      if (fetchMock.mock.calls.length < 2) return streamResponse(toolCallChunks('c1', 'pwd'))
      return streamResponse(textChunks('好'))
    })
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
    expect(live).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const call of fetchMock.mock.calls) {
      const notice = noticeOf(call)
      expect(notice).toContain('passed with exit 0')
      expect(notice).not.toContain('failed with exit 1')
    }
    expect(result.content).toBe('好')
    expect(JSON.stringify(result.transcript)).not.toContain('Current verification evidence')
  })

  it('falls back to the snapshot when the getter throws and still finishes the turn', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'pwd')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript: [],
      user: '现在',
      verification: passed,
      currentVerification: () => {
        throw new Error('verification read failed')
      },
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(result.error).toBeUndefined()
    expect(result.stopped).toBeUndefined()
    expect(result.content).toBe('好')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const call of fetchMock.mock.calls) expect(noticeOf(call)).toContain('passed with exit 0')
    expect(JSON.stringify(result.transcript)).not.toContain('Current verification evidence')
    expect(JSON.stringify(result.transcript)).not.toContain('verification read failed')
  })

  it('uses the retry snapshot when a later read throws', async () => {
    let calls = 0
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c2', 'pwd')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings,
      transcript: [{ role: 'user', content: '你好' }],
      mode: 'default',
      requestsSent: 1,
      verification: aborted,
      currentVerification: () => {
        calls += 1
        if (calls > 1) throw new Error('later read failed')
        return passed
      },
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(calls).toBe(2)
    expect(noticeOf(fetchMock.mock.calls[0] ?? [])).toContain('passed with exit 0')
    const second = noticeOf(fetchMock.mock.calls[1] ?? [])
    expect(second).toContain('was aborted and did not complete')
    expect(second).not.toContain('passed with exit 0')
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('好')
    expect(JSON.stringify(result.transcript)).not.toContain('Current verification evidence')
    expect(JSON.stringify(result.transcript)).not.toContain('later read failed')
  })
})

function sent(call: unknown[]): { role: string; content?: unknown }[] {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content?: unknown }[] }
  return body.messages
}

function noticeOf(call: unknown[]): string {
  return sent(call)
    .filter((message) => message.role === 'system')
    .map((message) => String(message.content ?? ''))
    .join('\n')
}
