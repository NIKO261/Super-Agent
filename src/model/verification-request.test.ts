import { afterEach, describe, expect, it, vi } from 'vitest'
import { systemPrompt } from '../agent/prompt'
import { toolRoundNotice } from '../agent/rounds'
import { UNSAVED_PATH_LIMIT, unsavedNotice } from '../agent/unsaved'
import { buildRequestPreview, fittedPayload } from '../agent/preview'
import { emptyUsage, estimateMessages } from '../agent/usage'
import { sse, streamResponse, textChunks, toolCallChunks } from '../test/helpers'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { resetDiskSyncForTests, useIde } from './store'
import { defaultSettings } from './types'
import { emptyVerification, formatVerificationLabel, type VerificationState } from './verification'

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
    expect(systems).toEqual([systemPrompt(), unsavedNotice(['note.js']), toolRoundNotice()])
    expect(systems.some((line) => line.includes('Current verification evidence'))).toBe(false)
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
      unsavedPaths: ['note.js'],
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
      undefined,
      ['note.js'],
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

  it('sends the evidence recorded during the turn on each later request', async () => {
    const workspace = new MemoryWorkspace({})
    let tests = 0
    workspace.exec = async (command) => {
      if (command === 'npm test') {
        tests += 1
        return tests === 1
          ? { code: 0, output: 'ok LEAK secret-output' }
          : { code: 1, output: 'fail LEAK secret-output' }
      }
      return { code: 0, output: 'hi LEAK secret-output' }
    }
    setWorkspace(workspace)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'ps echo hi')))
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c2', 'ps npm test')))
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c3', 'write a.txt\nhi\n.')))
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c4', 'ps npm test')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    arm('s-live', emptyVerification())
    resetDiskSyncForTests()
    useIde.setState({
      ready: false,
      buffers: { 'note.js': { content: 'draft', saved: 'draft' } },
      settings: { ...defaultSettings, confirmTerminal: false, autoApply: true },
    })
    expect(await useIde.getState().send('跑一下', [])).toBe(true)
    await settle()

    expect(fetchMock).toHaveBeenCalledTimes(5)
    const notices = fetchMock.mock.calls.map((call) => systemText(call).slice(1).join('\n'))
    expect(notices[0]).toBe(toolRoundNotice())
    expect(notices[0]).not.toContain('Current verification evidence')
    expect(notices[1]).toContain('the command "echo hi" exited 0')
    expect(notices[1]).toContain('not a test command')
    expect(notices[2]).toContain('the test command "npm test" passed with exit 0')
    expect(notices[3]).toContain('previously exited 0')
    expect(notices[3]).toContain('does not prove the current files')
    const staleNotice = systemText(fetchMock.mock.calls[3] ?? []).find((line) => line.startsWith('Current verification evidence')) ?? ''
    expect(staleNotice.split('\n').filter((line) => line === 'a.txt')).toEqual(['a.txt'])
    expect(staleNotice).not.toContain('hi')
    expect(staleNotice).not.toContain('draft')
    expect(notices[4]).toContain('failed with exit 1')
    expect(notices[4]).not.toContain('does not prove the current files')
    expect(notices[4]).not.toContain('a.txt')
    expect(notices[4]).toContain('Incomplete output clip, not the full log (exit code is the only verdict):')
    expect(notices[4]).toContain('fail LEAK secret-output')
    expect(notices[4]).not.toContain('passed with exit 0')
    for (const notice of notices.filter((_, index) => index !== 4)) {
      expect(notice).not.toContain('secret-output')
      expect(notice).not.toContain('Incomplete output clip')
    }
    for (const notice of notices) {
      expect(notice).not.toContain('base64')
      expect(notice).not.toContain('data:image')
    }
    const transcript = JSON.stringify(useIde.getState().sessions[0]?.transcript)
    expect(transcript).not.toContain('Current verification evidence')
    expect(transcript).not.toContain('Incomplete output clip')
    expect(useIde.getState().sessions[0]?.messages.at(-1)?.content).toBe('好')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'draft' })
    expect(await workspace.read('a.txt')).toBe('hi\n')
    expect(useIde.getState().verification.lastTest).toMatchObject({ command: 'npm test', code: 1, fresh: true })
  })

  it('replaces a passing test with a timeout on the next request', async () => {
    const workspace = new MemoryWorkspace({})
    let tests = 0
    const output = 'Error: boom\napi_key=supersecretvalue'
    workspace.exec = async (command) => {
      if (command !== 'npm test') throw new Error(`unexpected ${command}`)
      tests += 1
      if (tests === 1) return { code: 0, output: 'ok' }
      throw `timeout\n${output}`
    }
    setWorkspace(workspace)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'ps npm test')))
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c2', 'ps npm test')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    arm('s-timeout', emptyVerification())
    resetDiskSyncForTests()
    useIde.setState({
      ready: false,
      buffers: { 'note.js': { content: 'draft', saved: 'draft' } },
      settings: { ...defaultSettings, confirmTerminal: false, autoApply: true },
    })
    expect(await useIde.getState().send('跑测试', [])).toBe(true)
    await settle()
    expect(tests).toBe(2)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const first = systemText(fetchMock.mock.calls[0] ?? [])
    expect(first.some((line) => line.includes('Current verification evidence'))).toBe(false)
    const second = systemText(fetchMock.mock.calls[1] ?? []).join('\n')
    expect(second).toContain('the test command "npm test" passed with exit 0')
    expect(second).not.toContain('timed out')
    const third = systemText(fetchMock.mock.calls[2] ?? []).join('\n')
    expect(third).toContain('the command "npm test" timed out and did not complete')
    expect(third).toContain('This is not evidence the tests passed.')
    expect(third).toContain('Incomplete output clip, not the full log:')
    expect(third).toContain('Error: boom')
    expect(third).toContain('[secret]')
    expect(third).not.toContain('supersecretvalue')
    expect(third).not.toContain('failed with exit')
    expect(third).not.toContain('exit 1')
    expect(third).not.toContain('passed with exit 0')
    expect(third).not.toContain('was aborted')
    const thirdBody = JSON.parse(String((fetchMock.mock.calls[2]?.[1] as { body?: string } | undefined)?.body)) as {
      messages: { role: string; content?: string }[]
    }
    const toolText = thirdBody.messages.filter((message) => message.role === 'tool').map((message) => String(message.content ?? '')).join('\n')
    expect(toolText).toContain(`! timeout\n${output}`)
    expect(toolText).not.toContain('exit 1')
    const transcript = JSON.stringify(useIde.getState().sessions[0]?.transcript)
    expect(transcript).toContain('! timeout')
    expect(transcript).not.toContain('Current verification evidence')
    expect(transcript).not.toContain('Incomplete output clip')
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('未完成 · 已超时')
    expect(useIde.getState().sessions[0]?.messages.at(-1)?.content).toBe('好')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'draft' })
  })

  it('sends a rejection on the next request when a command is refused', async () => {
    const workspace = new MemoryWorkspace({})
    let ran = false
    workspace.exec = async () => {
      ran = true
      return { code: 0, output: 'ok' }
    }
    setWorkspace(workspace)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'ps npm test')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    arm('s-reject', emptyVerification())
    resetDiskSyncForTests()
    useIde.setState({
      ready: false,
      buffers: { 'note.js': { content: 'draft', saved: 'draft' } },
      settings: { ...defaultSettings, confirmTerminal: true, autoApply: true },
    })
    expect(await useIde.getState().send('跑测试', [])).toBe(true)
    await vi.waitFor(() => expect(useIde.getState().pendingPs?.command).toBe('npm test'))
    expect(systemText(fetchMock.mock.calls[0] ?? []).some((line) => line.includes('Current verification evidence'))).toBe(false)
    useIde.getState().pendingPs?.resolve(false)
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    const second = systemText(fetchMock.mock.calls[1] ?? [])
    expect(second[1]).toContain('was rejected and did not complete')
    expect(second[1]).not.toContain('failed with exit')
    await settle()
    expect(ran).toBe(false)
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain('Current verification evidence')
    expect(useIde.getState().sessions[0]?.messages.at(-1)?.content).toBe('好')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'draft' })
  })

  it('uses evidence updated during a retry on the next round of that resume', async () => {
    const workspace = new MemoryWorkspace({})
    workspace.exec = async () => ({ code: 1, output: 'nope LEAK secret-output' })
    setWorkspace(workspace)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(quota())
      .mockResolvedValueOnce(streamResponse(toolCallChunks('c1', 'ps npm test')))
      .mockResolvedValueOnce(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    arm('s-retry-live', passed)
    resetDiskSyncForTests()
    useIde.setState({
      ready: false,
      buffers: { 'note.js': { content: 'draft', saved: 'draft' } },
      settings: { ...defaultSettings, confirmTerminal: false, autoApply: true },
    })
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    expect(systemText(fetchMock.mock.calls[0] ?? [])[1]).toContain('passed with exit 0')

    expect(await useIde.getState().retryRequest()).toBe(true)
    await settle()
    const retryFirst = systemText(fetchMock.mock.calls[1] ?? [])
    const retrySecond = systemText(fetchMock.mock.calls[2] ?? [])
    expect(retryFirst[1]).toContain('passed with exit 0')
    const retryNotice = retrySecond[1] ?? ''
    expect(retryFirst[1]).not.toContain('Incomplete output clip')
    expect(retryFirst[1]).not.toContain('secret-output')
    expect(retryNotice).toContain('failed with exit 1')
    expect(retryNotice).not.toContain('passed with exit 0')
    expect(retryNotice).toContain('Incomplete output clip, not the full log (exit code is the only verdict):')
    expect(retryNotice).toContain('nope LEAK secret-output')
    expect(retryNotice).not.toContain('base64')
    const transcript = JSON.stringify(useIde.getState().sessions[0]?.transcript)
    expect(transcript).not.toContain('Current verification evidence')
    expect(transcript).not.toContain('Incomplete output clip')
    const messages = useIde.getState().sessions[0]?.messages ?? []
    expect(messages.filter((message) => message.role === 'user')).toHaveLength(1)
    expect(messages.at(-1)?.content).toBe('好')
    expect(useIde.getState().buffers['note.js']).toEqual({ content: 'draft', saved: 'draft' })
  })

  it('names recorded paths on a send, keeps a no-path stale sentence, and leaves both out of the transcript', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const bare: VerificationState = {
      editEpoch: 2,
      lastCommand: { command: 'npm test', code: 0, outputExcerpt: 'FILE BODY', at: 2, disposition: 'ran' },
      lastTest: { command: 'npm test', code: 0, outputExcerpt: 'FILE BODY', at: 2, disposition: 'ran', fresh: false },
    }
    arm('s-stale-empty', bare)
    expect(await useIde.getState().send('你好', [])).toBe(true)
    await settle()
    const first = systemText(fetchMock.mock.calls[0] ?? [])
    const emptyStale = first.find((line) => line.startsWith('Current verification evidence')) ?? ''
    expect(emptyStale).toContain('previously exited 0')
    expect(emptyStale).toContain('does not prove the current files')
    expect(emptyStale).toContain('Unsaved editor buffers may be listed in the separate unsaved notice.')
    expect(emptyStale).not.toContain('note.js')
    expect(emptyStale).not.toContain('draft')
    expect(emptyStale).not.toContain('FILE BODY')
    expect(emptyStale).not.toContain('# +')
    expect(first.some((line) => line.startsWith('Unsaved editor buffers:'))).toBe(true)
    expect(JSON.stringify(useIde.getState().sessions[0]?.transcript)).not.toContain('Current verification evidence')

    const many = Array.from({ length: UNSAVED_PATH_LIMIT + 1 }, (_, index) => `p${String(index).padStart(2, '0')}.ts`)
    const hidden = many.length - UNSAVED_PATH_LIMIT
    const tail = Math.ceil(UNSAVED_PATH_LIMIT / 2)
    const head = UNSAVED_PATH_LIMIT - tail
    useIde.setState({
      verification: {
        editEpoch: 3,
        lastCommand: { command: 'npm test', code: 0, outputExcerpt: 'FILE BODY', at: 3, disposition: 'ran' },
        lastTest: {
          command: 'npm test',
          code: 0,
          outputExcerpt: 'FILE BODY',
          at: 3,
          disposition: 'ran',
          fresh: false,
          stalePaths: [...many].reverse(),
        },
      },
    })
    expect(await useIde.getState().send('再看', [])).toBe(true)
    await settle()
    const second = systemText(fetchMock.mock.calls[1] ?? [])
    const listed = second.find((line) => line.startsWith('Current verification evidence')) ?? ''
    expect(listed).toContain('does not prove the current files')
    const lines = listed.split('\n')
    const start = lines.indexOf(many[0]!)
    expect(lines.slice(start, start + head)).toEqual(many.slice(0, head))
    expect(lines[start + head]).toBe(`# +${hidden}`)
    expect(lines.slice(start + head + 1, start + head + 1 + tail)).toEqual(many.slice(many.length - tail))
    expect(listed).toContain('The # +N line counts paths left out of this list.')
    expect(listed).not.toContain(many[head]!)
    expect(listed).not.toContain('FILE BODY')
    expect(listed).not.toContain('draft')
    expect(listed).not.toContain('Unsaved editor buffers may be listed')
    const transcript = JSON.stringify(useIde.getState().sessions[0]?.transcript)
    expect(transcript).not.toContain('Current verification evidence')
    expect(transcript).not.toContain('# +')
    expect(transcript).not.toContain(many[0])
    expect(transcript).not.toContain('FILE BODY')
  })

  it('sends a stale non-test command without its old failure clip', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamResponse(textChunks('好')))
    vi.stubGlobal('fetch', fetchMock)
    const staleCommand: VerificationState = {
      editEpoch: 4,
      lastCommand: {
        command: 'npx tsc -b',
        code: 2,
        outputExcerpt: 'error TS2307 FILE BODY',
        at: 4,
        disposition: 'ran',
        fresh: false,
        stalePaths: ['src/a.ts'],
      },
      lastTest: null,
    }
    arm('s-stale-command', staleCommand)
    expect(await useIde.getState().send('再编', [])).toBe(true)
    await settle()
    const sent = systemText(fetchMock.mock.calls[0] ?? [])
    const notice = sent.find((line) => line.startsWith('Current verification evidence')) ?? ''
    expect(notice).toContain('the command "npx tsc -b" previously exited 2')
    expect(notice).toContain('does not prove the current files')
    expect(notice).toContain('src/a.ts')
    expect(notice).not.toContain('the command "npx tsc -b" exited 2')
    expect(notice).not.toContain('Incomplete output clip')
    expect(notice).not.toContain('FILE BODY')
    expect(notice).not.toContain('error TS2307')
    expect(notice).not.toContain('draft')
    const transcript = JSON.stringify(useIde.getState().sessions[0]?.transcript)
    expect(transcript).not.toContain('Current verification evidence')
    expect(transcript).not.toContain('src/a.ts')
    expect(transcript).not.toContain('FILE BODY')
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
