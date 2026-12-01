import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VerificationState } from '../model/verification'
import { ioFor, sse, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { MemoryWorkspace } from '../workspace/memory'
import { BUDGET_STOP_SUFFIX } from './budget'
import { resumeTurn, runTurn, stripPauseNote, transcriptBeforePause, type ToolView } from './loop'
import { isContextOverflowError, ModelError, type OaiMessage, type Settings } from './openai'
import { OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS, OVERFLOW_TOOL_RESULT_KEEP_CHARS, OVERFLOW_USER_TEXT_KEEP_CHARS, buildRequestPreview, fittedPayload, overflowPayloadFit } from './preview'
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
      expect(text).not.toContain('The latest user message was excerpted')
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

  it('settles a failed tighter retry separately from the overflow rejection', async () => {
    const settled: TokenUsage[] = []
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody({ prompt_tokens: 2500, completion_tokens: 1 }))
      .mockResolvedValueOnce(overflowBody({ prompt_tokens: 900, completion_tokens: 0 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings,
      transcript: prior(charsThatSplit()),
      user: '现在',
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
    expect(settled.map((usage) => [usage.promptTokens, usage.completionTokens])).toEqual([[2500, 1], [900, 0]])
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

  it('skips the tighter retry when overflow usage plus that prompt would meet the token cap', async () => {
    const history: OaiMessage[] = []
    const user = '现在'
    const usage = 4_000
    const chosen = crossingCap(history, user, 0, usage)
    const turnSettings: Settings = { ...settings, maxSessionTokens: chosen.cap }
    const settled: TokenUsage[] = []
    const fetchMock = vi.fn().mockResolvedValueOnce(overflowBody({ prompt_tokens: usage, completion_tokens: 0 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: turnSettings,
      transcript: history,
      user,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: (update) => {
        if (update.settled) settled.push(update.settled.usage)
      },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(estimateMessages(sentMessages(fetchMock.mock.calls[0] ?? []))).toBe(chosen.ordinary)
    expect(result.stopped).toBe('budget')
    expect(result.error).toBeUndefined()
    expect(result.requestsSent).toBe(1)
    expect(settled.map((item) => item.promptTokens)).toEqual([usage])
    expect(result.content).toContain('模型拒绝了这次发送，因为上下文超出窗口')
    expect(result.content).toContain('更紧的重试没有发送')
    expect(result.content).toContain(`本会话估计 token 已用 ${formatTokens(usage)}，这一条约 ${formatTokens(chosen.tight)}，会达到上限 ${formatTokens(chosen.cap)}`)
    expect(result.content).not.toContain('到达上限')
    expectOverflowBudgetNote(result.content)
    expect(stripPauseNote(result.content)).toBe('')
    expect(transcriptBeforePause(result.transcript).at(-1)).toMatchObject({ role: 'user', content: user })
    expect(JSON.stringify(transcriptBeforePause(result.transcript))).not.toContain('不会自己再请求')
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
    const preview = buildRequestPreview({
      transcript: history,
      user,
      model: 'test',
      contextWindow,
      maxRequests: turnSettings.maxRequests,
      maxSessionTokens: chosen.cap,
      requestsSent: 0,
      sessionTokens: 0,
    })
    expect(preview.estimatedTokens).toBe(chosen.ordinary)
  })

  it('skips the tighter retry when the rejected call usage already reaches the token cap', async () => {
    const history: OaiMessage[] = []
    const user = '现在'
    const cap = capAboveOrdinary(history, user, 0)
    const usage = cap
    const settled: TokenUsage[] = []
    const fetchMock = vi.fn().mockResolvedValueOnce(overflowBody({ prompt_tokens: usage, completion_tokens: 0 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: { ...settings, maxSessionTokens: cap },
      transcript: history,
      user,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: (update) => {
        if (update.settled) settled.push(update.settled.usage)
      },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.stopped).toBe('budget')
    expect(result.error).toBeUndefined()
    expect(result.requestsSent).toBe(1)
    expect(settled.map((item) => item.promptTokens)).toEqual([usage])
    expect(result.content).toContain(`本会话估计 token 已用 ${formatTokens(usage)}，到达上限 ${formatTokens(cap)}`)
    expect(result.content).not.toContain('会达到上限')
    expect(result.content).toContain('更紧的重试没有发送')
    expectOverflowBudgetNote(result.content)
    expect(stripPauseNote(result.content)).toBe('')
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
  })

  it('skips the tighter retry when there is no overflow usage and the tighter prompt alone would meet the cap', async () => {
    const history: OaiMessage[] = [
      { role: 'user', content: '旧' },
      { role: 'assistant', content: '短' },
    ]
    // Just over the overflow user-text cap. The excerpt notice costs more than
    // the few characters removed, so the tighter prompt is still the larger one
    // and can meet a session cap the ordinary fit clears. A much longer paste is
    // excerpted down and becomes the smaller prompt.
    const user = '新'.repeat(OVERFLOW_USER_TEXT_KEEP_CHARS + 8)
    const chosen = capBetweenFits(history, user)
    const fetchMock = vi.fn().mockResolvedValueOnce(overflowBody())
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: { ...settings, maxSessionTokens: chosen.cap },
      transcript: history,
      user,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(estimateMessages(sentMessages(fetchMock.mock.calls[0] ?? []))).toBe(chosen.ordinary)
    expect(estimateMessages(sentMessages(fetchMock.mock.calls[0] ?? []))).toBeLessThan(chosen.tight)
    expect(result.stopped).toBe('budget')
    expect(result.error).toBeUndefined()
    expect(result.requestsSent).toBe(1)
    expect(result.content).toContain(`本会话估计 token 已用 ${formatTokens(0)}，这一条约 ${formatTokens(chosen.tight)}，会达到上限 ${formatTokens(chosen.cap)}`)
    expect(result.content).not.toContain('到达上限')
    expectOverflowBudgetNote(result.content)
    expect(stripPauseNote(result.content)).toBe('')
    expect(transcriptBeforePause(result.transcript).map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
    const preview = buildRequestPreview({
      transcript: history,
      user,
      model: 'test',
      contextWindow,
      maxRequests: settings.maxRequests,
      maxSessionTokens: chosen.cap,
      requestsSent: 0,
      sessionTokens: 0,
    })
    expect(preview.estimatedTokens).toBe(chosen.ordinary)
    expect(preview.estimatedTokens).toBeLessThan(chosen.tight)
  })

  it('still refits once when no session token cap is set', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody({ prompt_tokens: 2500, completion_tokens: 0 }))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const open: Settings = {
      baseUrl: settings.baseUrl,
      model: settings.model,
      apiKey: '',
      contextWindow,
      maxRequests: 2,
    }
    const result = await runTurn({
      settings: open,
      transcript: prior(charsThatSplit()),
      user: '现在',
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.content).toBe('好')
    expect(result.error).toBeUndefined()
    expect(result.stopped).toBeUndefined()
    expect(result.requestsSent).toBe(1)
    expect(notice(sentMessages(fetchMock.mock.calls[0] ?? []))).toContain('This is request 1 of 2')
    expect(notice(sentMessages(fetchMock.mock.calls[1] ?? []))).toContain('This is request 1 of 2')
  })

  it('keeps an earlier write when overflow usage already meets the cap', async () => {
    const workspace = new MemoryWorkspace({})
    const script = 'write a.txt\nhi\n.'
    const cap = 50_000
    const settled: TokenUsage[] = []
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse([
        sse({
          choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'ax', arguments: JSON.stringify({ script }) } }] } }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
        'data: [DONE]\n\n',
      ]))
      .mockResolvedValueOnce(overflowBody({ prompt_tokens: 80_000, completion_tokens: 0 }))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runTurn({
      settings: { ...settings, maxRequests: 4, maxSessionTokens: cap },
      transcript: [],
      user: 'go',
      signal: new AbortController().signal,
      io: ioFor(workspace),
      onUpdate: (update) => {
        if (update.settled) settled.push(update.settled.usage)
      },
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.stopped).toBe('budget')
    expect(result.error).toBeUndefined()
    expect(result.requestsSent).toBe(2)
    expect(result.edits.map((edit) => edit.path)).toEqual(['a.txt'])
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(settled.map((item) => item.promptTokens)).toEqual([100, 80_000])
    expect(result.content).toContain(`到达上限 ${formatTokens(cap)}`)
    expect(result.content).toContain('上下文超出')
    expectOverflowBudgetNote(result.content)
    expect(stripPauseNote(result.content)).toBe('')
    expect(transcriptBeforePause(result.transcript).at(-1)?.role).toBe('tool')
    expect(JSON.stringify(result.transcript)).toContain('hi')
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
  })

  it('shortens a huge latest tool result on the overflow retry and leaves the transcript whole', async () => {
    const huge = hugeLatestLog()
    const edit = { path: 'a.txt', before: '', after: 'hi\n', created: true }
    const transcript: OaiMessage[] = [
      { role: 'user', content: 'go' },
      toolCall('c1', 'cat big.log'),
      { role: 'tool', tool_call_id: 'c1', content: huge },
    ]
    const tools: ToolView[] = [{ id: 'c1', script: 'cat big.log', output: huge, status: 'ok', edits: [edit] }]
    const workspace = new MemoryWorkspace({ 'a.txt': 'hi\n' })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody({ prompt_tokens: 2500, completion_tokens: 0 }))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const seen: string[] = []
    const result = await resumeTurn({
      settings,
      transcript,
      tools,
      mode: 'default',
      unsavedPaths,
      signal: new AbortController().signal,
      io: ioFor(workspace),
      onUpdate: (update) => {
        const output = update.tools.find((tool) => tool.id === 'c1')?.output
        if (output != null) seen.push(output)
      },
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('好')
    expect(result.requestsSent).toBe(1)
    expect(result.edits).toEqual([])
    expect(result.tools).toEqual(tools)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    const first = sentMessages(fetchMock.mock.calls[0] ?? [])
    const retry = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(streamFlag(fetchMock.mock.calls[1] ?? [])).toBe(true)
    expect(JSON.stringify(first)).toContain(huge)
    expect(JSON.stringify(first)).not.toContain('truncated')
    expect(toolContent(retry, 'c1')).toBe(overflowExcerpt(huge))
    expect(JSON.stringify(retry)).toContain('TAILMARK')
    expect(JSON.stringify(retry)).not.toContain('m'.repeat(2_000))
    expect(JSON.stringify(retry)).toContain('Tool results were truncated to fit the context window')
    expect(JSON.stringify(retry)).not.toContain('Older tool results were truncated')
    expect(JSON.stringify(retry)).toContain('Unsaved editor buffers')
    expect(JSON.stringify(retry)).toContain('src/app.ts')
    expect(notice(first)).toContain('This is request 1 of 2')
    expect(notice(retry)).toContain('This is request 1 of 2')
    expect(notice(retry)).toContain(`Session tokens already used are about ${formatTokens(2500)}`)
    expect(result.transcript.find((message) => message.tool_call_id === 'c1')?.content).toBe(huge)
    expect(result.tools[0]?.output).toBe(huge)
    expect(result.tools[0]?.edits).toEqual([edit])
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((output) => output === huge)).toBe(true)
    expect(JSON.stringify(result.transcript)).not.toContain('Tool results were truncated')
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
    const sentOrdinary = fittedPayload(
      transcript,
      'default',
      contextWindow,
      null,
      { maxRequests: settings.maxRequests, maxSessionTokens: settings.maxSessionTokens, requestsSent: 0, sessionTokens: 0 },
      { round: 0, maxRounds: MAX_ROUNDS },
      unsavedPaths,
    )
    expect(estimateMessages(first)).toBe(estimateMessages(sentOrdinary))
    expect(sentOrdinary.find((message) => message.tool_call_id === 'c1')?.content).toBe(huge)
    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow,
      unsavedPaths,
      maxRequests: settings.maxRequests,
      maxSessionTokens: settings.maxSessionTokens,
      requestsSent: 0,
      sessionTokens: 0,
    })
    const ordinary = fittedPayload(
      [...transcript, { role: 'user', content: '现在' }],
      'default',
      contextWindow,
      null,
      { maxRequests: settings.maxRequests, maxSessionTokens: settings.maxSessionTokens, requestsSent: 0, sessionTokens: 0 },
      { round: 0, maxRounds: MAX_ROUNDS },
      unsavedPaths,
    )
    expect(preview.estimatedTokens).toBe(estimateMessages(ordinary))
    expect(preview.shortenedToolResults).toBe(0)
    expect(ordinary.find((message) => message.tool_call_id === 'c1')?.content).toBe(huge)
    expect(estimateMessages(retry)).toBeLessThan(estimateMessages(first))
  })

  it('drops an earlier picture on the overflow retry and leaves the transcript whole', async () => {
    const earlierPicture = `data:image/png;base64,${'A'.repeat(80)}`
    const latestPicture = `data:image/png;base64,${'B'.repeat(80)}`
    const earlier = pictureMessage('旧图', earlierPicture)
    const latest = pictureMessage('新图', latestPicture)
    const edit = { path: 'a.txt', before: '', after: 'hi\n', created: true }
    const transcript: OaiMessage[] = [
      earlier,
      latest,
      {
        role: 'assistant',
        content: '中'.repeat(30_000),
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ax', arguments: JSON.stringify({ script: 'pwd' }) } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'd src' },
    ]
    const tools: ToolView[] = [{ id: 'c1', script: 'pwd', output: 'd src', status: 'ok', edits: [edit] }]
    const workspace = new MemoryWorkspace({ 'a.txt': 'hi\n' })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody({ prompt_tokens: 2500, completion_tokens: 0 }))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings,
      transcript,
      tools,
      mode: 'default',
      unsavedPaths,
      signal: new AbortController().signal,
      io: ioFor(workspace),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('好')
    expect(result.requestsSent).toBe(1)
    expect(result.edits).toEqual([])
    expect(result.tools).toEqual(tools)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    const first = sentMessages(fetchMock.mock.calls[0] ?? [])
    const retry = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(JSON.stringify(first)).toContain(earlierPicture)
    expect(JSON.stringify(first)).toContain(latestPicture)
    expect(JSON.stringify(first)).not.toContain('Earlier attached pictures were omitted')
    expect(JSON.stringify(retry)).not.toContain(earlierPicture)
    expect(JSON.stringify(retry)).toContain(latestPicture)
    expect(retry.find((message) => JSON.stringify(message.content).includes(latestPicture))?.content).toEqual(latest.content)
    const pictureNotice = systemText(retry, 'Earlier attached pictures were omitted')
    expect(pictureNotice).toContain('Earlier attached pictures were omitted')
    expect(pictureNotice).toContain('Do not assume you can still see them')
    expect(pictureNotice).not.toContain('base64')
    expect(pictureNotice).not.toContain('data:image')
    expect(pictureNotice).not.toContain(earlierPicture)
    expect(notice(retry)).toContain('This is request 1 of 2')
    expect(notice(retry)).toContain(`Session tokens already used are about ${formatTokens(2500)}`)
    expect(JSON.stringify(retry)).toContain('Unsaved editor buffers')
    expect(JSON.stringify(retry)).toContain('src/app.ts')
    expect(result.transcript).toContain(earlier)
    expect(result.transcript).toContain(latest)
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
    const ordinary = fittedPayload(
      transcript,
      'default',
      contextWindow,
      null,
      { maxRequests: settings.maxRequests, maxSessionTokens: settings.maxSessionTokens, requestsSent: 0, sessionTokens: 0 },
      { round: 0, maxRounds: MAX_ROUNDS },
      unsavedPaths,
    )
    expect(ordinary).toContain(earlier)
    expect(estimateMessages(first)).toBe(estimateMessages(ordinary))
    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow,
      unsavedPaths,
      maxRequests: settings.maxRequests,
      maxSessionTokens: settings.maxSessionTokens,
      requestsSent: 0,
      sessionTokens: 0,
    })
    expect(preview.kept.some((line) => line.label.includes('图片'))).toBe(true)
    expect(JSON.stringify(preview)).not.toContain('base64')
    expect(JSON.stringify(preview)).not.toContain('Earlier attached pictures were omitted')
  })

  it('does not send a third time when dropping earlier pictures still overflows', async () => {
    const earlierPicture = `data:image/png;base64,${'C'.repeat(80)}`
    const latestPicture = `data:image/png;base64,${'D'.repeat(80)}`
    const earlier = pictureMessage('旧图', earlierPicture)
    const latest = pictureMessage('新图', latestPicture)
    const edit = { path: 'a.txt', before: '', after: 'hi\n', created: true }
    const transcript: OaiMessage[] = [
      earlier,
      latest,
      {
        role: 'assistant',
        content: '中'.repeat(30_000),
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ax', arguments: JSON.stringify({ script: 'pwd' }) } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'd src' },
    ]
    const tools: ToolView[] = [{ id: 'c1', script: 'pwd', output: 'd src', status: 'ok', edits: [edit] }]
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody())
      .mockResolvedValueOnce(overflowBody())
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings,
      transcript,
      tools,
      mode: 'default',
      unsavedPaths,
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({ 'a.txt': 'hi\n' })),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.requestsSent).toBe(1)
    expect(result.error).toBeInstanceOf(ModelError)
    expect(isContextOverflowError(result.error)).toBe(true)
    expect(result.edits).toEqual([])
    expect(result.tools).toEqual(tools)
    const retry = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(JSON.stringify(retry)).not.toContain(earlierPicture)
    expect(JSON.stringify(retry)).toContain(latestPicture)
    const pictureNotice = systemText(retry, 'Earlier attached pictures were omitted')
    expect(pictureNotice).toContain('Do not assume you can still see them')
    expect(pictureNotice).not.toContain('base64')
    expect(pictureNotice).not.toContain(earlierPicture)
    expect(result.transcript).toContain(earlier)
    expect(result.transcript).toContain(latest)
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
    expect(JSON.stringify(result.transcript)).not.toContain('Unsaved editor buffers')
    expect(JSON.stringify(result.transcript)).not.toContain('src/app.ts')
  })

  it('does not send a third time when the shortened latest result still overflows', async () => {
    const huge = hugeLatestLog()
    const transcript: OaiMessage[] = [
      { role: 'user', content: 'go' },
      toolCall('c1', 'cat big.log'),
      { role: 'tool', tool_call_id: 'c1', content: huge },
    ]
    const tools: ToolView[] = [{ id: 'c1', script: 'cat big.log', output: huge, status: 'ok' }]
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody())
      .mockResolvedValueOnce(overflowBody())
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings,
      transcript,
      tools,
      mode: 'default',
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.requestsSent).toBe(1)
    expect(result.error).toBeInstanceOf(ModelError)
    expect(isContextOverflowError(result.error)).toBe(true)
    expect(toolContent(sentMessages(fetchMock.mock.calls[1] ?? []), 'c1')).toBe(overflowExcerpt(huge))
    expect(JSON.stringify(sentMessages(fetchMock.mock.calls[0] ?? []))).toContain(huge)
    expect(result.transcript.find((message) => message.tool_call_id === 'c1')?.content).toBe(huge)
    expect(result.tools[0]?.output).toBe(huge)
    expect(result.edits).toEqual([])
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
  })

  it('excerpts a huge latest user message on the overflow retry and leaves the transcript whole', async () => {
    const huge = `${'H'.repeat(2_000)}${'m'.repeat(8_000)}TAILMARK${'T'.repeat(2_000)}`
    const picture = `data:image/png;base64,${'B'.repeat(80)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const textPart = { type: 'text' as const, text: huge }
    const latest: OaiMessage = { role: 'user', content: [textPart, imagePart] }
    const edit = { path: 'a.txt', before: '', after: 'hi\n', created: true }
    const transcript: OaiMessage[] = [
      { role: 'user', content: 'keep-early' },
      latest,
      toolCall('c1', 'pwd'),
      { role: 'tool', tool_call_id: 'c1', content: 'd src' },
    ]
    const tools: ToolView[] = [{ id: 'c1', script: 'pwd', output: 'd src', status: 'ok', edits: [edit] }]
    const workspace = new MemoryWorkspace({ 'a.txt': 'hi\n' })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody({ prompt_tokens: 2500, completion_tokens: 0 }))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings,
      transcript,
      tools,
      mode: 'default',
      unsavedPaths,
      signal: new AbortController().signal,
      io: ioFor(workspace),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('好')
    expect(result.requestsSent).toBe(1)
    expect(result.edits).toEqual([])
    expect(result.tools).toEqual(tools)
    expect(await workspace.read('a.txt')).toBe('hi\n')
    const first = sentMessages(fetchMock.mock.calls[0] ?? [])
    const retry = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(streamFlag(fetchMock.mock.calls[1] ?? [])).toBe(true)
    expect(JSON.stringify(first)).toContain(huge)
    expect(JSON.stringify(first)).toContain(picture)
    expect(JSON.stringify(first)).not.toContain('The latest user message was excerpted')
    const sentUser = retry.find((message) => JSON.stringify(message.content).includes(picture))
    expect(sentUser?.content).toEqual([
      { type: 'text', text: userTextExcerpt(huge) },
      imagePart,
    ])
    expect(JSON.stringify(retry)).toContain(picture)
    expect(JSON.stringify(retry)).not.toContain('TAILMARK')
    expect(JSON.stringify(retry)).not.toContain('m'.repeat(2_000))
    expect(JSON.stringify(retry)).toContain('d src')
    const userNotice = systemText(retry, 'The latest user message was excerpted')
    expect(userNotice).toBe('The latest user message was excerpted to fit the context window. It is incomplete. Do not treat it as the full text.')
    expect(userNotice).not.toContain('base64')
    expect(userNotice).not.toContain('data:image')
    expect(userNotice).not.toContain(picture)
    expect(userNotice).not.toContain(huge)
    expect(JSON.stringify(retry)).not.toContain('Tool results were truncated')
    expect(notice(retry)).toContain('This is request 1 of 2')
    expect(notice(retry)).toContain(`Session tokens already used are about ${formatTokens(2500)}`)
    expect(JSON.stringify(retry)).toContain('Unsaved editor buffers')
    expect(JSON.stringify(retry)).toContain('src/app.ts')
    expect(result.transcript).toContain(latest)
    expect(latest.content).toEqual([textPart, imagePart])
    expect(textPart.text).toBe(huge)
    expect(result.tools[0]?.output).toBe('d src')
    expect(result.tools[0]?.edits).toEqual([edit])
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
    const sentOrdinary = fittedPayload(
      transcript,
      'default',
      contextWindow,
      null,
      { maxRequests: settings.maxRequests, maxSessionTokens: settings.maxSessionTokens, requestsSent: 0, sessionTokens: 0 },
      { round: 0, maxRounds: MAX_ROUNDS },
      unsavedPaths,
    )
    expect(estimateMessages(first)).toBe(estimateMessages(sentOrdinary))
    expect(JSON.stringify(sentOrdinary)).toContain(huge)
    expect(JSON.stringify(sentOrdinary)).not.toContain('The latest user message was excerpted')
    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow,
      unsavedPaths,
      maxRequests: settings.maxRequests,
      maxSessionTokens: settings.maxSessionTokens,
      requestsSent: 0,
      sessionTokens: 0,
    })
    const ordinary = fittedPayload(
      [...transcript, { role: 'user', content: '现在' }],
      'default',
      contextWindow,
      null,
      { maxRequests: settings.maxRequests, maxSessionTokens: settings.maxSessionTokens, requestsSent: 0, sessionTokens: 0 },
      { round: 0, maxRounds: MAX_ROUNDS },
      unsavedPaths,
    )
    expect(preview.estimatedTokens).toBe(estimateMessages(ordinary))
    expect(JSON.stringify(ordinary)).toContain(huge)
    expect(JSON.stringify(ordinary)).not.toContain('The latest user message was excerpted')
    expect(JSON.stringify(preview)).not.toContain('base64')
    expect(JSON.stringify(preview)).not.toContain('The latest user message was excerpted')
    expect(estimateMessages(retry)).toBeLessThan(estimateMessages(first))
  })

  it('does not send a third time when the excerpted latest user message still overflows', async () => {
    const huge = `${'H'.repeat(2_000)}${'m'.repeat(8_000)}TAILMARK${'T'.repeat(2_000)}`
    const transcript: OaiMessage[] = [{ role: 'user', content: huge }]
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody())
      .mockResolvedValueOnce(overflowBody())
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings,
      transcript,
      tools: [],
      mode: 'default',
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({})),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.requestsSent).toBe(1)
    expect(result.error).toBeInstanceOf(ModelError)
    expect(isContextOverflowError(result.error)).toBe(true)
    expect(result.edits).toEqual([])
    expect(result.tools).toEqual([])
    const first = sentMessages(fetchMock.mock.calls[0] ?? [])
    const retry = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(JSON.stringify(first)).toContain(huge)
    expect(JSON.stringify(first)).not.toContain('The latest user message was excerpted')
    expect(retry.at(-1)?.content).toBe(userTextExcerpt(huge))
    const userNotice = systemText(retry, 'The latest user message was excerpted')
    expect(userNotice).toContain('It is incomplete')
    expect(userNotice).toContain('Do not treat it as the full text')
    expect(userNotice).not.toContain('base64')
    expect(userNotice).not.toContain(huge)
    expect(result.transcript.at(-1)?.content).toBe(huge)
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
  })

  it('excerpts huge earlier and latest tool-call arguments on the overflow retry and leaves the transcript whole', async () => {
    const args = toolCallArgsBlob()
    const shortArgs = '{"script":"pwd"}'
    const earlierArgs = `${'E'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS + 400)}`
    const picture = `data:image/png;base64,${'P'.repeat(40)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const earlier: OaiMessage = {
      role: 'assistant',
      content: 'old write',
      tool_calls: [{ id: 'old', type: 'function', function: { name: 'write', arguments: earlierArgs } }],
    }
    const latest: OaiMessage = {
      role: 'assistant',
      content: 'wrote a.txt',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'ax', arguments: args } },
        { id: 'c2', type: 'function', function: { name: 'ax', arguments: shortArgs } },
      ],
    }
    const edit = { path: 'a.txt', before: '', after: 'kept\n', created: true }
    const transcript: OaiMessage[] = [
      { role: 'user', content: 'keep-early' },
      earlier,
      { role: 'tool', tool_call_id: 'old', content: 'wrote old' },
      latest,
      { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'wrote a.txt' }, imagePart] },
      { role: 'tool', tool_call_id: 'c2', content: 'd src' },
    ]
    const tools: ToolView[] = [
      { id: 'old', script: 'write old', output: 'wrote old', status: 'ok' },
      { id: 'c1', script: 'write a.txt', output: 'wrote a.txt', status: 'ok', edits: [edit] },
      { id: 'c2', script: 'pwd', output: 'd src', status: 'ok' },
    ]
    const workspace = new MemoryWorkspace({ 'a.txt': 'kept\n' })
    const wide = { ...settings, contextWindow: 1_000_000 }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody({ prompt_tokens: 2500, completion_tokens: 0 }))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings: wide,
      transcript,
      tools,
      mode: 'default',
      unsavedPaths,
      signal: new AbortController().signal,
      io: ioFor(workspace),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.error).toBeUndefined()
    expect(result.content).toBe('好')
    expect(result.requestsSent).toBe(1)
    expect(result.edits).toEqual([])
    expect(result.tools).toEqual(tools)
    expect(await workspace.read('a.txt')).toBe('kept\n')
    const first = sentMessages(fetchMock.mock.calls[0] ?? [])
    const retry = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(streamFlag(fetchMock.mock.calls[1] ?? [])).toBe(true)
    expect(callArguments(first, 'c1')).toBe(args)
    expect(callArguments(first, 'c2')).toBe(shortArgs)
    expect(callArguments(first, 'old')).toBe(earlierArgs)
    expect(JSON.stringify(first)).not.toContain('The latest tool-call arguments were excerpted')
    expect(JSON.stringify(first)).not.toContain('Earlier tool-call arguments were excerpted')
    expect(JSON.stringify(first)).not.toContain('Tool-call arguments were excerpted')
    expect(callArguments(retry, 'c1')).toBe(toolCallArgsExcerpt(args))
    expect(callArguments(retry, 'c2')).toBe(shortArgs)
    expect(callArguments(retry, 'old')).toBe(toolCallArgsExcerpt(earlierArgs))
    expect(retry.find((message) => message.tool_calls?.some((call) => call.id === 'old'))?.content).toBe('old write')
    expect(retry.find((message) => message.tool_calls?.some((call) => call.id === 'old'))?.tool_calls?.[0]).toMatchObject({ id: 'old', type: 'function', function: { name: 'write' } })
    expect(retry.find((message) => message.tool_calls?.some((call) => call.id === 'c1'))?.content).toBe('wrote a.txt')
    const sentTool = retry.find((message) => message.tool_call_id === 'c1')
    expect(sentTool?.content).toEqual([{ type: 'text', text: 'wrote a.txt' }, imagePart])
    expect(JSON.stringify(retry)).toContain(picture)
    expect(JSON.stringify(retry)).not.toContain('ARGSECRET')
    expect(JSON.stringify(retry)).not.toContain('Earlier attached pictures were omitted')
    const argsNotice = systemText(retry, 'Tool-call arguments were excerpted')
    expect(argsNotice).toBe('Tool-call arguments were excerpted to fit the context window. They are incomplete. Do not treat them as the full arguments. Re-read the file or re-run the tool if you need the missing part.')
    expect(argsNotice).not.toMatch(/\blatest\b/)
    expect(argsNotice).not.toMatch(/\bearlier\b/i)
    expect(retry.filter((message) => message.role === 'system' && String(message.content).includes('arguments were excerpted'))).toHaveLength(1)
    expect(JSON.stringify(retry)).not.toContain('The latest tool-call arguments were excerpted')
    expect(JSON.stringify(retry)).not.toContain('Earlier tool-call arguments were excerpted')
    expect(argsNotice).not.toContain('base64')
    expect(argsNotice).not.toContain('data:image')
    expect(argsNotice).not.toContain(args)
    expect(argsNotice).not.toContain(earlierArgs)
    expect(argsNotice).not.toContain('ARGSECRET')
    expect(JSON.stringify(retry)).not.toContain('Tool results were truncated')
    expect(JSON.stringify(retry)).not.toContain('The latest user message was excerpted')
    expect(notice(retry)).toContain('This is request 1 of 2')
    expect(notice(retry)).toContain(`Session tokens already used are about ${formatTokens(2500)}`)
    expect(JSON.stringify(retry)).toContain('Unsaved editor buffers')
    expect(JSON.stringify(retry)).toContain('src/app.ts')
    expect(result.transcript).toContain(latest)
    expect(result.transcript).toContain(earlier)
    expect(latest.tool_calls?.[0]?.function.arguments).toBe(args)
    expect(earlier.tool_calls?.[0]?.function.arguments).toBe(earlierArgs)
    expect(result.tools[1]?.output).toBe('wrote a.txt')
    expect(result.tools[1]?.edits).toEqual([edit])
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
    const sentOrdinary = fittedPayload(
      transcript,
      'default',
      wide.contextWindow,
      null,
      { maxRequests: settings.maxRequests, maxSessionTokens: settings.maxSessionTokens, requestsSent: 0, sessionTokens: 0 },
      { round: 0, maxRounds: MAX_ROUNDS },
      unsavedPaths,
    )
    expect(estimateMessages(first)).toBe(estimateMessages(sentOrdinary))
    expect(sentOrdinary.find((message) => message.tool_calls?.some((call) => call.id === 'c1'))?.tool_calls?.[0]?.function.arguments).toBe(args)
    expect(sentOrdinary.find((message) => message.tool_calls?.some((call) => call.id === 'old'))?.tool_calls?.[0]?.function.arguments).toBe(earlierArgs)
    expect(JSON.stringify(sentOrdinary)).not.toContain('The latest tool-call arguments were excerpted')
    expect(JSON.stringify(sentOrdinary)).not.toContain('Earlier tool-call arguments were excerpted')
    expect(JSON.stringify(sentOrdinary)).not.toContain('Tool-call arguments were excerpted')
    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow: wide.contextWindow,
      unsavedPaths,
      maxRequests: settings.maxRequests,
      maxSessionTokens: settings.maxSessionTokens,
      requestsSent: 0,
      sessionTokens: 0,
    })
    const ordinary = fittedPayload(
      [...transcript, { role: 'user', content: '现在' }],
      'default',
      wide.contextWindow,
      null,
      { maxRequests: settings.maxRequests, maxSessionTokens: settings.maxSessionTokens, requestsSent: 0, sessionTokens: 0 },
      { round: 0, maxRounds: MAX_ROUNDS },
      unsavedPaths,
    )
    expect(preview.estimatedTokens).toBe(estimateMessages(ordinary))
    expect(ordinary.find((message) => message.tool_calls?.some((call) => call.id === 'c1'))?.tool_calls?.[0]?.function.arguments).toBe(args)
    expect(ordinary.find((message) => message.tool_calls?.some((call) => call.id === 'old'))?.tool_calls?.[0]?.function.arguments).toBe(earlierArgs)
    expect(JSON.stringify(ordinary)).not.toContain('The latest tool-call arguments were excerpted')
    expect(JSON.stringify(ordinary)).not.toContain('Earlier tool-call arguments were excerpted')
    expect(JSON.stringify(ordinary)).not.toContain('Tool-call arguments were excerpted')
    expect(JSON.stringify(preview)).not.toContain('base64')
    expect(JSON.stringify(preview)).not.toContain('The latest tool-call arguments were excerpted')
    expect(JSON.stringify(preview)).not.toContain('Earlier tool-call arguments were excerpted')
    expect(JSON.stringify(preview)).not.toContain('Tool-call arguments were excerpted')
    expect(estimateMessages(retry)).toBeLessThan(estimateMessages(first))
  })

  it('does not send a third time when the excerpted tool-call arguments still overflow', async () => {
    const args = toolCallArgsBlob()
    const latest: OaiMessage = {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ax', arguments: args } }],
    }
    const transcript: OaiMessage[] = [
      { role: 'user', content: 'go' },
      latest,
      { role: 'tool', tool_call_id: 'c1', content: 'wrote a.txt' },
    ]
    const tools: ToolView[] = [{ id: 'c1', script: 'write a.txt', output: 'wrote a.txt', status: 'ok' }]
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(overflowBody())
      .mockResolvedValueOnce(overflowBody())
    vi.stubGlobal('fetch', fetchMock)
    const result = await resumeTurn({
      settings,
      transcript,
      tools,
      mode: 'default',
      signal: new AbortController().signal,
      io: ioFor(new MemoryWorkspace({ 'a.txt': 'kept\n' })),
      onUpdate: () => undefined,
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.requestsSent).toBe(1)
    expect(result.error).toBeInstanceOf(ModelError)
    expect(isContextOverflowError(result.error)).toBe(true)
    expect(result.edits).toEqual([])
    expect(result.tools).toEqual(tools)
    const first = sentMessages(fetchMock.mock.calls[0] ?? [])
    const retry = sentMessages(fetchMock.mock.calls[1] ?? [])
    expect(callArguments(first, 'c1')).toBe(args)
    expect(JSON.stringify(first)).not.toContain('The latest tool-call arguments were excerpted')
    expect(callArguments(retry, 'c1')).toBe(toolCallArgsExcerpt(args))
    const argsNotice = systemText(retry, 'The latest tool-call arguments were excerpted')
    expect(argsNotice).toContain('They are incomplete')
    expect(argsNotice).toContain('Do not treat them as the full arguments')
    expect(argsNotice).toContain('Re-read the file or re-run the tool')
    expect(argsNotice).not.toContain('base64')
    expect(argsNotice).not.toContain(args)
    expect(result.transcript).toContain(latest)
    expect(latest.tool_calls?.[0]?.function.arguments).toBe(args)
    expect(storedWithoutOverflowFit(result.transcript)).toBe(true)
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
    // The latest assistant text keeps this size knob. Earlier assistant text
    // is excerpted on the overflow fit, and an earlier user message would be too.
    { role: 'assistant', content: '旧' },
    toolCall('old', 'cat old.log'),
    { role: 'tool', tool_call_id: 'old', content: longTool },
    { role: 'assistant', content: '中间' },
    { role: 'user', content: '再看一眼' },
    {
      role: 'assistant',
      content: '旧'.repeat(chars),
      tool_calls: [{ id: 'new', type: 'function', function: { name: 'ax', arguments: JSON.stringify({ script: 'pwd' }) } }],
    },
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

function sentMessages(call: unknown[]): {
  role: string
  content?: unknown
  tool_call_id?: string
  tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[]
}[] {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as {
    messages: {
      role: string
      content?: unknown
      tool_call_id?: string
      tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[]
    }[]
  }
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

function expectOverflowBudgetNote(content: string): void {
  expect(content.endsWith(BUDGET_STOP_SUFFIX)).toBe(true)
  expect(content).toContain('上下文超出')
  expect(content).toContain('更紧的重试没有发送')
  expect(content).toContain('这是估计，不会自己再请求')
  expect(content).not.toContain('自动')
  expect(content).not.toContain('\n')
}

function storedWithoutOverflowFit(transcript: readonly OaiMessage[]): boolean {
  const stored = JSON.stringify(transcript)
  return !stored.includes('Earlier conversation was omitted')
    && !stored.includes('Earlier attached pictures were omitted')
    && !stored.includes('Older tool results were truncated')
    && !stored.includes('Tool results were truncated')
    && !stored.includes('The latest user message was excerpted')
    && !stored.includes('Earlier user messages were excerpted')
    && !stored.includes('User messages were excerpted')
    && !stored.includes('The latest tool-call arguments were excerpted')
    && !stored.includes('Earlier tool-call arguments were excerpted')
    && !stored.includes('Tool-call arguments were excerpted')
    && !stored.includes('Earlier assistant messages were excerpted')
}

function pictureMessage(text: string, url: string): OaiMessage {
  return {
    role: 'user',
    content: [
      { type: 'text', text },
      { type: 'image_url', image_url: { url } },
    ],
  }
}

function systemText(messages: { role: string; content?: unknown }[], prefix: string): string {
  const found = messages.find((message) => message.role === 'system' && String(message.content).startsWith(prefix))
  return String(found?.content ?? '')
}

function hugeLatestLog(): string {
  return `${'H'.repeat(500)}${'m'.repeat(2_000)}TAILMARK${'T'.repeat(200)}`
}

function overflowExcerpt(text: string): string {
  const keep = OVERFLOW_TOOL_RESULT_KEEP_CHARS
  const headChars = Math.ceil(keep / 2)
  const tailChars = keep - headChars
  return `${text.slice(0, headChars)}\n# +${text.length - keep}\n${text.slice(text.length - tailChars)}`
}

function userTextExcerpt(text: string): string {
  const keep = OVERFLOW_USER_TEXT_KEEP_CHARS
  const headChars = Math.ceil(keep / 2)
  const tailChars = keep - headChars
  return `${text.slice(0, headChars)}\n# +${text.length - keep}\n${text.slice(text.length - tailChars)}`
}

function toolCallArgsExcerpt(text: string): string {
  const keep = OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS
  const headChars = Math.ceil(keep / 2)
  const tailChars = keep - headChars
  return `${text.slice(0, headChars)}\n# +${text.length - keep}\n${text.slice(text.length - tailChars)}`
}

function toolCallArgsBlob(): string {
  const secret = `data:image/png;base64,${'M'.repeat(200)}ARGSECRET`
  return `${'H'.repeat(900)}${secret}${'T'.repeat(900)}`
}

function callArguments(messages: { tool_calls?: { id: string; function: { arguments: string } }[] }[], id: string): string | undefined {
  for (const message of messages) {
    const call = message.tool_calls?.find((item) => item.id === id)
    if (call) return call.function.arguments
  }
  return undefined
}

function toolContent(messages: { role: string; content?: unknown; tool_call_id?: string }[], id: string): unknown {
  return messages.find((message) => message.tool_call_id === id)?.content
}

function promptTokens(
  history: readonly OaiMessage[],
  user: string,
  cap: number,
  sessionTokens: number,
  tight: boolean,
  maxRequests = settings.maxRequests,
): number {
  return estimateMessages(fittedPayload(
    [...history, { role: 'user', content: user }],
    'default',
    contextWindow,
    undefined,
    { maxRequests, maxSessionTokens: cap, requestsSent: 0, sessionTokens },
    { round: 0, maxRounds: MAX_ROUNDS },
    undefined,
    tight ? overflowPayloadFit(contextWindow) : null,
  ))
}

/** Cap where the ordinary send still fits, and usage plus the tighter estimate meets it. */
function crossingCap(history: readonly OaiMessage[], user: string, sessionTokens: number, usage: number): { cap: number; ordinary: number; tight: number } {
  const after = sessionTokens + usage
  let cap = after + 1
  let ordinary = 0
  let tight = 0
  for (let attempt = 0; attempt < 8; attempt += 1) {
    ordinary = promptTokens(history, user, cap, sessionTokens, false)
    tight = promptTokens(history, user, cap, after, true)
    const projected = after + tight
    if (projected === cap && sessionTokens + ordinary < cap && after < cap) return { cap, ordinary, tight }
    cap = projected
  }
  throw new Error(`no token cap blocks only the tighter retry (ordinary ${ordinary}, tight ${tight}, cap ${cap})`)
}

/** A cap the ordinary prompt still fits under, so a rejected call can report usage that lands on it. */
function capAboveOrdinary(history: readonly OaiMessage[], user: string, sessionTokens: number): number {
  let cap = 20_000
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const ordinary = promptTokens(history, user, cap, sessionTokens, false)
    if (sessionTokens + ordinary < cap) return cap
    cap = sessionTokens + ordinary + 1_000
  }
  throw new Error('ordinary prompt does not fit under a raised token cap')
}

/** Cap the ordinary fit still clears and the tighter fit meets, with no usage added. */
function capBetweenFits(history: readonly OaiMessage[], user: string): { cap: number; ordinary: number; tight: number } {
  let cap = 30_000
  let ordinary = 0
  let tight = 0
  for (let attempt = 0; attempt < 8; attempt += 1) {
    ordinary = promptTokens(history, user, cap, 0, false)
    tight = promptTokens(history, user, cap, 0, true)
    if (ordinary < cap && tight >= cap && tight > ordinary) return { cap, ordinary, tight }
    cap = tight
  }
  throw new Error(`tighter fit is not above the ordinary fit (ordinary ${ordinary}, tight ${tight}, cap ${cap})`)
}
