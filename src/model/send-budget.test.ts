import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyUsage } from '../agent/usage'
import { sse, streamResponse } from '../test/helpers'
import { useIde } from './store'
import { defaultSettings } from './types'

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
  })
  vi.unstubAllGlobals()
})

describe('send budget', () => {
  it('refuses to start when the session is already at the token budget', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const id = 's1'
    useIde.setState({
      running: false,
      activeSessionId: id,
      settings: { ...defaultSettings, maxSessionTokens: 100, maxRequests: 4 },
      buffers: { 'a.js': { content: 'dirty', saved: 'clean' } },
      activePath: 'a.js',
      sessions: [{
        id,
        title: '新对话',
        messages: [],
        transcript: [],
        updatedAt: 1,
        usage: { ...emptyUsage, promptTokens: 80, completionTokens: 20 },
      }],
    })
    const started = await useIde.getState().send('再改一下', ['a.js'])
    expect(started).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(useIde.getState().sessions[0]?.messages).toEqual([])
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'dirty', saved: 'clean' })
    expect(useIde.getState().running).toBe(false)
    expect(useIde.getState().status).toContain('没有发送')
  })

  it('starts when the limit is unset, and does not touch an unsaved buffer', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      sse({ choices: [{ delta: { content: '好' } }], usage: { prompt_tokens: 12, completion_tokens: 1 } }),
      'data: [DONE]\n\n',
    ]))
    vi.stubGlobal('fetch', fetchMock)
    const id = 's2'
    useIde.setState({
      running: false,
      activeSessionId: id,
      settings: { ...defaultSettings, maxRequests: 0, maxSessionTokens: 0 },
      buffers: { 'a.js': { content: 'dirty', saved: 'clean' } },
      activePath: null,
      selection: null,
      sessions: [{ id, title: '新对话', messages: [], transcript: [], updatedAt: 1 }],
    })
    const started = await useIde.getState().send('你好', [])
    expect(started).toBe(true)
    await vi.waitFor(() => {
      expect(useIde.getState().running).toBe(false)
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(useIde.getState().sessions[0]?.messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(useIde.getState().sessions[0]?.messages[1]?.content).toBe('好')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'dirty', saved: 'clean' })
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as { body?: string } | undefined)?.body)) as { messages: { content?: unknown }[] }
    expect(JSON.stringify(body.messages)).not.toContain('Current budget')
  })

  it('sends the budget notice with the first request and does not store it', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse([
      sse({ choices: [{ delta: { content: '好' } }], usage: { prompt_tokens: 12, completion_tokens: 1 } }),
      'data: [DONE]\n\n',
    ]))
    vi.stubGlobal('fetch', fetchMock)
    const id = 's3'
    useIde.setState({
      running: false,
      activeSessionId: id,
      settings: { ...defaultSettings, maxRequests: 4, maxSessionTokens: 80_000 },
      buffers: { 'a.js': { content: 'dirty', saved: 'clean' } },
      activePath: null,
      selection: null,
      sessions: [{
        id,
        title: '新对话',
        messages: [],
        transcript: [],
        updatedAt: 1,
        usage: { ...emptyUsage, promptTokens: 30, completionTokens: 10 },
      }],
    })
    const started = await useIde.getState().send('你好', [])
    expect(started).toBe(true)
    await vi.waitFor(() => {
      expect(useIde.getState().running).toBe(false)
    })
    const body = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as { body?: string } | undefined)?.body)) as { messages: { role: string; content?: unknown }[] }
    const notice = body.messages.find((message) => message.role === 'system' && String(message.content).startsWith('Current budget'))
    expect(String(notice?.content)).toContain('This is request 1 of 4, so 3 further completions may follow.')
    expect(String(notice?.content)).toContain('estimate')
    expect(String(notice?.content)).toContain('The cap is')
    expect(useIde.getState().sessions[0]?.messages[1]?.content).toBe('好')
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain('Current budget')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'dirty', saved: 'clean' })
  })
})
