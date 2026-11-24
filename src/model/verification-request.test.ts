import { afterEach, describe, expect, it, vi } from 'vitest'
import { systemPrompt } from '../agent/prompt'
import { buildRequestPreview, fittedPayload } from '../agent/preview'
import { emptyUsage, estimateMessages } from '../agent/usage'
import { sse, streamResponse, textChunks } from '../test/helpers'
import { useIde } from './store'
import { defaultSettings } from './types'
import { emptyVerification, type VerificationState } from './verification'

const leak = 'LEAK data:image/png;base64,DDDD secret-output'

const passed: VerificationState = {
  editEpoch: 1,
  lastCommand: { command: 'npm test', code: 0, outputExcerpt: leak, at: 1, disposition: 'ran' },
  lastTest: { command: 'npm test', code: 0, outputExcerpt: leak, at: 1, disposition: 'ran', fresh: true },
}

const other: VerificationState = {
  editEpoch: 3,
  lastCommand: { command: 'echo hi', code: 0, outputExcerpt: leak, at: 3, disposition: 'ran' },
  lastTest: null,
}

afterEach(() => {
  useIde.getState().stop()
  useIde.setState({
    running: false,
    status: '',
    sessions: [],
    activeSessionId: '',
    settings: defaultSettings,
    buffers: {},
    tabs: [],
    activePath: null,
    selection: null,
    undo: [],
    verification: emptyVerification(),
  })
  vi.unstubAllGlobals()
})

describe('verification evidence travels with send and retry', () => {
  it('sends the evidence from send time and retries with the evidence at retry time', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(quota())
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    arm('s-evidence', passed)
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()

    const first = systemText(fetchMock.mock.calls[0] ?? [])
    expect(first[0]).toBe(systemPrompt())
    expect(first[1]).toContain('the test command "npm test" passed with exit 0')
    expect(first[1]).not.toContain('secret-output')
    expect(first[1]).not.toContain('base64')
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain('Current verification evidence')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })

    useIde.setState({ verification: other })
    expect(await useIde.getState().retryRequest()).toBe(true)
    await settle()

    const second = systemText(fetchMock.mock.calls[1] ?? [])
    expect(second[1]).toContain('the command "echo hi" exited 0')
    expect(second[1]).toContain('not test evidence')
    expect(second[1]).not.toContain('this test command passed')
    expect(second[1]).not.toContain('base64')
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain('Current verification evidence')
    expect(useIde.getState().sessions[0]?.messages.at(-1)?.content).toBe('好')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
  })

  it('does not spend a notice when the status bar has no record', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    arm('s-empty', emptyVerification())
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    const systems = systemText(fetchMock.mock.calls[0] ?? [])
    expect(systems).toEqual([systemPrompt()])
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain('Current verification evidence')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
  })

  it('blocks send when the evidence notice would meet the token budget', async () => {
    const cap = 80_000
    const previewAt = (sessionTokens: number, verification?: VerificationState) => buildRequestPreview({
      transcript: [],
      user: '你好',
      model: defaultSettings.model,
      contextWindow: defaultSettings.contextWindow,
      maxSessionTokens: cap,
      requestsSent: 0,
      sessionTokens,
      verification,
    })
    let sessionTokens = cap - previewAt(0, passed).estimatedTokens
    let evidence = previewAt(sessionTokens, passed)
    let bare = previewAt(sessionTokens)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      evidence = previewAt(sessionTokens, passed)
      bare = previewAt(sessionTokens)
      if (sessionTokens + evidence.estimatedTokens >= cap && sessionTokens + bare.estimatedTokens < cap) break
      sessionTokens = cap - evidence.estimatedTokens
    }
    expect(evidence.estimatedTokens).toBeGreaterThan(bare.estimatedTokens)
    expect(sessionTokens + evidence.estimatedTokens).toBeGreaterThanOrEqual(cap)
    expect(sessionTokens + bare.estimatedTokens).toBeLessThan(cap)

    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      sse({ choices: [{ delta: { content: '好' } }] }),
      'data: [DONE]\n\n',
    ]))
    vi.stubGlobal('fetch', fetchMock)
    arm('s-budget', passed)
    useIde.setState({
      settings: { ...defaultSettings, maxSessionTokens: cap },
      sessions: useIde.getState().sessions.map((session) => ({
        ...session,
        usage: { ...emptyUsage, promptTokens: sessionTokens },
      })),
    })
    expect(await useIde.getState().send('你好', [])).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(useIde.getState().sessions[0]?.messages).toEqual([])
    expect(useIde.getState().status).toContain('没有发送')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })

    useIde.setState({ verification: emptyVerification(), status: '' })
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const systems = systemText(fetchMock.mock.calls[0] ?? [])
    expect(systems[0]).toBe(systemPrompt())
    expect(systems.some((line) => line.startsWith('Current budget'))).toBe(true)
    expect(systems.some((line) => line.includes('Current verification evidence'))).toBe(false)
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain('Current budget')
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain('Current verification evidence')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
  })

  it('uses the retry-time notice in the retry budget', async () => {
    const fetchMock = vi.fn().mockResolvedValue(quota())
    vi.stubGlobal('fetch', fetchMock)
    arm('s-retry-budget', emptyVerification())
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const session = useIde.getState().sessions[0]
    expect(session).toBeTruthy()
    if (!session) return
    const mode = session.messages.at(-1)?.promptMode ?? 'default'
    const requestsSent = session.messages.at(-1)?.requestsSent ?? 1
    const cap = 80_000
    const tokensAt = (sessionTokens: number, verification: VerificationState) => estimateMessages(fittedPayload(
      session.transcript,
      mode,
      defaultSettings.contextWindow,
      verification,
      { maxSessionTokens: cap, requestsSent, sessionTokens },
    ))
    let sessionTokens = cap - tokensAt(0, passed)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const evidence = tokensAt(sessionTokens, passed)
      const bare = tokensAt(sessionTokens, emptyVerification())
      if (sessionTokens + evidence >= cap && sessionTokens + bare < cap) break
      sessionTokens = cap - evidence
    }
    expect(tokensAt(sessionTokens, passed)).toBeGreaterThan(tokensAt(sessionTokens, emptyVerification()))
    expect(sessionTokens + tokensAt(sessionTokens, passed)).toBeGreaterThanOrEqual(cap)
    expect(sessionTokens + tokensAt(sessionTokens, emptyVerification())).toBeLessThan(cap)
    useIde.setState({
      verification: passed,
      settings: { ...defaultSettings, maxSessionTokens: cap },
      sessions: useIde.getState().sessions.map((item) => ({
        ...item,
        usage: { ...emptyUsage, promptTokens: sessionTokens },
      })),
    })
    expect(await useIde.getState().retryRequest()).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(useIde.getState().status).toContain('暂停')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })

    useIde.setState({ verification: emptyVerification(), status: '' })
    fetchMock.mockResolvedValueOnce(streamResponse(textChunks('好')))
    expect(await useIde.getState().retryRequest()).toBe(true)
    await settle()
    const systems = systemText(fetchMock.mock.calls[1] ?? [])
    expect(systems[0]).toBe(systemPrompt())
    expect(systems.some((line) => line.startsWith('Current budget'))).toBe(true)
    expect(systems.some((line) => line.includes('Current verification evidence'))).toBe(false)
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain('Current budget')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'disk' })
  })
})

function arm(id: string, verification: VerificationState) {
  useIde.setState({
    running: false,
    activeSessionId: id,
    activePath: null,
    selection: null,
    settings: defaultSettings,
    buffers: { 'note.js': { content: 'draft', saved: 'disk' } },
    undo: [],
    verification,
    sessions: [{
      id,
      title: '已有',
      messages: [],
      transcript: [],
      updatedAt: 1,
    }],
  })
}

async function settle() {
  await vi.waitFor(() => expect(useIde.getState().running).toBe(false))
}

function quota(): Response {
  return new Response('{"error":{"message":"quota"}}', { status: 402, headers: { 'Content-Type': 'application/json' } })
}

function systemText(call: unknown[]): string[] {
  const init = call[1] as { body?: string } | undefined
  const body = JSON.parse(String(init?.body)) as { messages: { role: string; content?: unknown }[] }
  return body.messages.filter((message) => message.role === 'system').map((message) => String(message.content ?? ''))
}
