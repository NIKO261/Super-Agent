import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildRequestPreview, fittedPayload } from '../agent/preview'
import { systemPrompt } from '../agent/prompt'
import { toolRoundNotice } from '../agent/rounds'
import { UNSAVED_NOTICE_PREFIX, unsavedNotice } from '../agent/unsaved'
import { emptyUsage, estimateMessages } from '../agent/usage'
import { streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { dirtyPaths } from '../workspace/project'
import { resetDiskSyncForTests, useIde } from './store'
import { defaultSettings } from './types'
import { emptyVerification } from './verification'

const secret = 'sk-live-SECRET draft text'

afterEach(() => {
  resetDiskSyncForTests()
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
  replaceWithSample()
  vi.unstubAllGlobals()
})

describe('unsaved paths travel with send, retry, and continue', () => {
  it('sends the dirty paths and leaves them out of the transcript', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    arm('s-dirty', { 'note.js': { content: secret, saved: 'disk' } })
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    const systems = systemText(fetchMock.mock.calls[0] ?? [])
    expect(systems[0]).toBe(systemPrompt())
    expect(systems[1]).toBe(unsavedNotice(['note.js']))
    expect(systems[1]).not.toContain(secret)
    expect(systems[2]).toBe(toolRoundNotice())
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain(secret)
    expect(useIde.getState().sessions[0]?.messages.at(-1)?.content).toBe('好')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: secret, saved: 'disk' })

    useIde.setState({ buffers: { 'note.js': { content: secret, saved: secret } }, status: '' })
    fetchMock.mockResolvedValueOnce(streamResponse(textChunks('干净')))
    expect(await useIde.getState().send('再来', [])).toBe(true)
    await settle()
    const clean = systemText(fetchMock.mock.calls[1] ?? [])
    expect(clean.some((line) => line.startsWith(UNSAVED_NOTICE_PREFIX))).toBe(false)
    expect(useIde.getState().buffers['note.js']).toEqual({ content: secret, saved: secret })
  })

  it('uses the dirty set at the next request after the user saves or edits', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (fetchMock.mock.calls.length === 1) {
        useIde.setState({
          buffers: {
            'note.js': { content: secret, saved: secret },
            'src/next.js': { content: 'typed', saved: 'disk' },
          },
        })
        return streamResponse(toolCallChunks('c1', 'pwd'))
      }
      return streamResponse(textChunks('好'))
    })
    vi.stubGlobal('fetch', fetchMock)
    setWorkspace(new MemoryWorkspace({}))
    resetDiskSyncForTests()
    arm('s-live', { 'note.js': { content: secret, saved: 'disk' } })
    expect(await useIde.getState().send('现在', [])).toBe(true)
    await settle()
    expect(systemText(fetchMock.mock.calls[0] ?? [])[1]).toBe(unsavedNotice(['note.js']))
    const second = systemText(fetchMock.mock.calls[1] ?? []).find((line) => line.startsWith(UNSAVED_NOTICE_PREFIX)) ?? ''
    expect(second).toBe(unsavedNotice(['src/next.js']))
    expect(second).not.toContain('note.js')
    expect(second).not.toContain(secret)
    expect(second).not.toContain('typed')
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(useIde.getState().sessions[0]?.messages.at(-1)?.content).toBe('好')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: secret, saved: secret })
    expect(useIde.getState().buffers['src/next.js']).toEqual({ content: 'typed', saved: 'disk' })
  })

  it('blocks send when the unsaved notice would meet the token budget', async () => {
    const cap = 80_000
    const paths = ['note.js']
    const previewAt = (sessionTokens: number, unsavedPaths?: string[]) => buildRequestPreview({
      transcript: [],
      user: '你好',
      model: defaultSettings.model,
      contextWindow: defaultSettings.contextWindow,
      maxSessionTokens: cap,
      requestsSent: 0,
      sessionTokens,
      unsavedPaths,
    })
    let sessionTokens = cap - previewAt(0, paths).estimatedTokens
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const dirty = previewAt(sessionTokens, paths)
      const bare = previewAt(sessionTokens)
      if (sessionTokens + dirty.estimatedTokens >= cap && sessionTokens + bare.estimatedTokens < cap) break
      sessionTokens = cap - dirty.estimatedTokens
    }
    expect(previewAt(sessionTokens, paths).estimatedTokens).toBeGreaterThan(previewAt(sessionTokens).estimatedTokens)
    expect(sessionTokens + previewAt(sessionTokens, paths).estimatedTokens).toBeGreaterThanOrEqual(cap)
    expect(sessionTokens + previewAt(sessionTokens).estimatedTokens).toBeLessThan(cap)

    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    arm('s-budget', { 'note.js': { content: secret, saved: 'disk' } })
    useIde.setState({
      settings: { ...defaultSettings, maxSessionTokens: cap },
      sessions: useIde.getState().sessions.map((session) => ({
        ...session,
        usage: { ...emptyUsage, promptTokens: sessionTokens },
      })),
    })
    expect(dirtyPaths(useIde.getState().buffers)).toEqual(paths)
    expect(await useIde.getState().send('你好', [])).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(useIde.getState().sessions[0]?.messages).toEqual([])
    expect(useIde.getState().status).toContain('没有发送')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: secret, saved: 'disk' })

    useIde.setState({ buffers: { 'note.js': { content: secret, saved: secret } }, status: '' })
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    const systems = systemText(fetchMock.mock.calls[0] ?? [])
    expect(systems[0]).toBe(systemPrompt())
    expect(systems.some((line) => line.startsWith('Current budget'))).toBe(true)
    expect(systems.some((line) => line.startsWith(UNSAVED_NOTICE_PREFIX))).toBe(false)
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain('Current budget')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: secret, saved: secret })
  })

  it('retries with the dirty paths at retry time, and the retry budget counts them', async () => {
    const fetchMock = vi.fn().mockResolvedValue(quota())
    vi.stubGlobal('fetch', fetchMock)
    arm('s-retry', { 'note.js': { content: secret, saved: 'disk' } })
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    expect(systemText(fetchMock.mock.calls[0] ?? [])[1]).toBe(unsavedNotice(['note.js']))

    useIde.setState({
      buffers: {
        'note.js': { content: secret, saved: secret },
        'src/other.js': { content: 'later', saved: 'disk' },
      },
    })
    fetchMock.mockResolvedValueOnce(streamResponse(textChunks('好')))
    expect(await useIde.getState().retryRequest()).toBe(true)
    await settle()
    const retried = systemText(fetchMock.mock.calls[1] ?? [])
    expect(retried.find((line) => line.startsWith(UNSAVED_NOTICE_PREFIX))).toBe(unsavedNotice(['src/other.js']))
    expect(retried.join('\n')).not.toContain('note.js')
    expect(retried.join('\n')).not.toContain(secret)
    expect(retried.join('\n')).not.toContain('later')
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(useIde.getState().sessions[0]?.messages.at(-1)?.content).toBe('好')

    fetchMock.mockResolvedValueOnce(quota())
    expect(await useIde.getState().send('再失败', [])).toBe(true)
    await settle()
    const session = useIde.getState().sessions[0]
    expect(session).toBeTruthy()
    if (!session) return
    const mode = session.messages.at(-1)?.promptMode ?? 'default'
    const requestsSent = session.messages.at(-1)?.requestsSent ?? 1
    const cap = 80_000
    const paths = dirtyPaths(useIde.getState().buffers)
    expect(paths).toEqual(['src/other.js'])
    const tokensAt = (sessionTokens: number, unsavedPaths?: string[]) => estimateMessages(fittedPayload(
      session.transcript,
      mode,
      defaultSettings.contextWindow,
      emptyVerification(),
      { maxSessionTokens: cap, requestsSent, sessionTokens },
      undefined,
      unsavedPaths,
    ))
    let sessionTokens = cap - tokensAt(0, paths)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (sessionTokens + tokensAt(sessionTokens, paths) >= cap && sessionTokens + tokensAt(sessionTokens) < cap) break
      sessionTokens = cap - tokensAt(sessionTokens, paths)
    }
    expect(sessionTokens + tokensAt(sessionTokens, paths)).toBeGreaterThanOrEqual(cap)
    expect(sessionTokens + tokensAt(sessionTokens)).toBeLessThan(cap)
    useIde.setState({
      settings: { ...defaultSettings, maxSessionTokens: cap },
      sessions: useIde.getState().sessions.map((item) => ({
        ...item,
        usage: { ...emptyUsage, promptTokens: sessionTokens },
      })),
    })
    expect(await useIde.getState().retryRequest()).toBe(false)
    expect(useIde.getState().status).toContain('暂停')
    expect(useIde.getState().buffers['src/other.js']).toEqual({ content: 'later', saved: 'disk' })

    useIde.setState({
      buffers: { 'src/other.js': { content: 'later', saved: 'later' }, 'note.js': { content: secret, saved: secret } },
      status: '',
    })
    fetchMock.mockResolvedValueOnce(streamResponse(textChunks('重试好')))
    expect(await useIde.getState().retryRequest()).toBe(true)
    await settle()
    const allowed = systemText(fetchMock.mock.calls.at(-1) ?? [])
    expect(allowed.some((line) => line.startsWith('Current budget'))).toBe(true)
    expect(allowed.some((line) => line.startsWith(UNSAVED_NOTICE_PREFIX))).toBe(false)
    expect(useIde.getState().sessions[0]?.messages.at(-1)?.content).toBe('重试好')
    expect(useIde.getState().buffers['src/other.js']).toEqual({ content: 'later', saved: 'later' })
  })

  it('continues with the dirty paths at continue time, not the paths from the original send', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'pwd')))
      .mockResolvedValueOnce(streamResponse(textChunks('接着')))
    vi.stubGlobal('fetch', fetchMock)
    setWorkspace(new MemoryWorkspace({}))
    resetDiskSyncForTests()
    arm('s-continue', { 'src/a.js': { content: secret, saved: 'disk' } })
    useIde.setState({ settings: { ...defaultSettings, maxRequests: 1, confirmTerminal: false, autoApply: true } })
    expect(await useIde.getState().send('改一下', [])).toBe(true)
    await settle()
    expect(systemText(fetchMock.mock.calls[0] ?? []).find((line) => line.startsWith(UNSAVED_NOTICE_PREFIX))).toBe(unsavedNotice(['src/a.js']))
    expect(useIde.getState().sessions[0]?.messages.at(-1)?.continuable).toBe(true)
    expect(await useIde.getState().continueTurn()).toBe(false)

    useIde.setState({
      buffers: {
        'src/a.js': { content: secret, saved: secret },
        'src/b.js': { content: 'TYPED_BODY', saved: 'disk' },
      },
    })
    useIde.getState().updateSettings({ maxRequests: 2 })
    expect(await useIde.getState().continueTurn()).toBe(true)
    await settle()
    const continued = systemText(fetchMock.mock.calls[1] ?? [])
    expect(continued.find((line) => line.startsWith(UNSAVED_NOTICE_PREFIX))).toBe(unsavedNotice(['src/b.js']))
    expect(continued.join('\n')).not.toContain('src/a.js')
    expect(continued.join('\n')).not.toContain(secret)
    expect(continued.join('\n')).not.toContain('TYPED_BODY')
    expect(useIde.getState().sessions[0]?.messages.at(-1)?.content).toBe('接着')
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    expect(useIde.getState().buffers['src/a.js']).toEqual({ content: secret, saved: secret })
    expect(useIde.getState().buffers['src/b.js']).toEqual({ content: 'TYPED_BODY', saved: 'disk' })
  })
})

function arm(id: string, buffers: Record<string, { content: string; saved: string }>) {
  useIde.setState({
    running: false,
    activeSessionId: id,
    activePath: null,
    selection: null,
    settings: defaultSettings,
    buffers,
    undo: [],
    verification: emptyVerification(),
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
