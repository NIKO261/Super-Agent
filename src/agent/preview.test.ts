import { describe, expect, it } from 'vitest'
import { emptyVerification, type CommandDisposition, type VerificationState } from '../model/verification'
import type { OaiMessage } from './openai'
import { systemPrompt } from './prompt'
import { estimateMessages, fitMessages, promptBudget } from './usage'
import { buildRequestPreview, contextNotes, fittedPayload, messageLabel, pendingTranscript, previewSummary } from './preview'

const image = `data:image/png;base64,${'A'.repeat(4000)}`

describe('request preview', () => {
  it('keeps a short transcript and labels the estimate', () => {
    const transcript: OaiMessage[] = [
      { role: 'user', content: '先看测试' },
      { role: 'assistant', content: '好' },
    ]
    const preview = buildRequestPreview({
      transcript,
      user: '现在修 duration',
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
    })
    expect(preview.droppedMessages).toBe(0)
    expect(preview.droppedTurns).toBe(0)
    expect(preview.contextWindow).toBe(32_768)
    expect(preview.kept.map((line) => line.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(preview.kept[0]?.label).toBe('系统提示')
    expect(preview.kept.at(-1)?.label).toContain('现在修 duration')
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(preview.estimatedTokens).toBe(estimateMessages(fittedPayload(
      pendingTranscript(transcript, '现在修 duration', [], 'qwen2.5-coder:7b'),
      'default',
      32_768,
    )))
    expect(previewSummary(preview)).toContain('估计')
    expect(previewSummary(preview)).toContain('没有略过')
    expect(JSON.stringify(preview.kept)).not.toContain(systemPrompt().slice(40, 80))
  })

  it('drops earlier turns that do not fit, and keeps a tool call with its result', () => {
    const transcript: OaiMessage[] = [
      { role: 'user', content: '旧'.repeat(8000) },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c', type: 'function', function: { name: 'ax', arguments: '{"script":"ls"}' } }],
      },
      { role: 'tool', tool_call_id: 'c', content: 'd src' },
      { role: 'user', content: '中间一句' },
    ]
    const tight = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow: 2048,
    })
    expect(tight.droppedMessages).toBeGreaterThan(0)
    expect(tight.droppedTurns).toBeGreaterThan(0)
    expect(tight.kept.at(-1)?.label).toContain('现在')
    expect(tight.kept.some((line) => line.label.includes('旧'.repeat(40)))).toBe(false)
    expect(previewSummary(tight)).toContain('略过')
    expect(previewSummary(tight)).toContain('估计')

    const wide = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow: 1_000_000,
    })
    expect(wide.droppedMessages).toBe(0)
    expect(wide.droppedTurns).toBe(0)
    expect(wide.kept.map((line) => line.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user', 'user'])
    const tool = wide.kept.find((line) => line.role === 'assistant')
    expect(tool?.label).toBe('ax')
    expect(wide.estimatedTokens).toBeGreaterThan(tight.estimatedTokens)
  })

  it('counts an image as a small fixed cost and does not keep its base64', () => {
    const seen = buildRequestPreview({
      transcript: [],
      user: '看图',
      images: [image, 'https://example.com/secret.png'],
      model: 'deepseek/deepseek-v4.1-flash',
      contextWindow: 1_000_000,
    })
    const text = buildRequestPreview({
      transcript: [],
      user: '看图',
      model: 'deepseek/deepseek-v4.1-flash',
      contextWindow: 1_000_000,
    })
    expect(seen.estimatedTokens - text.estimatedTokens).toBe(1100)
    expect(seen.kept.at(-1)?.label).toContain('图片 1')
    expect(JSON.stringify(seen)).not.toContain('base64')
    expect(JSON.stringify(seen)).not.toContain(image)

    const blind = buildRequestPreview({
      transcript: [],
      user: '看图',
      images: [image],
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
    })
    expect(blind.estimatedTokens).toBe(buildRequestPreview({
      transcript: [],
      user: '看图',
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
    }).estimatedTokens)
    expect(blind.kept.at(-1)?.label).not.toContain('图片')
    expect(JSON.stringify(blind)).not.toContain('base64')
  })

  it('follows the same system prompt the turn will use', () => {
    const plain = buildRequestPreview({ transcript: [], user: '列一下文件', model: 'test', contextWindow: 8192 })
    const ui = buildRequestPreview({ transcript: [], user: '做一个登录页面', model: 'test', contextWindow: 8192 })
    const forced = buildRequestPreview({ transcript: [], user: '列一下文件', model: 'test', contextWindow: 8192, mode: 'frontend' })
    expect(ui.estimatedTokens).toBeGreaterThan(plain.estimatedTokens)
    expect(forced.estimatedTokens).toBeGreaterThan(plain.estimatedTokens)
    expect(plain.contextWindow).toBe(8192)
  })

  it('builds the same notes the send path attaches', () => {
    const notes = contextNotes({
      selection: { path: 'src/a.js', startLine: 2, endLine: 4, text: 'const n = 1\n' },
      activePath: 'src/other.js',
      mentions: [
        { path: 'src/b.js', content: 'one\n' },
        { path: 'src/gone.js', content: null },
      ],
    })
    expect(notes[0]).toBe('sel src/a.js:2-4\nconst n = 1\n')
    expect(notes.some((note) => note.startsWith('file src/other.js'))).toBe(false)
    expect(notes[1]).toBe('file src/b.js\none\n')
    expect(notes[2]).toBe('missing src/gone.js')
    const long = 'x\n'.repeat(90)
    expect(contextNotes({ selection: null, activePath: null, mentions: [{ path: 'big.js', content: long }] })[0]).toBe('file big.js 90L')
    const labeled = messageLabel({
      role: 'user',
      content: [{ type: 'text', text: `看 ${image}` }, { type: 'image_url', image_url: { url: image } }],
    })
    expect(labeled).not.toContain('base64')
    expect(labeled).toContain('[图片]')
  })

  it('leaves the payload unchanged when nothing is omitted', () => {
    const transcript: OaiMessage[] = [
      { role: 'user', content: '先看测试' },
      { role: 'assistant', content: '好' },
    ]
    const pending = pendingTranscript(transcript, '现在修 duration', [], 'qwen2.5-coder:7b')
    const payload = fittedPayload(pending, 'default', 32_768)
    expect(payload).toEqual(fitMessages(
      [{ role: 'system', content: systemPrompt() }, ...pending],
      promptBudget(32_768),
    ))
    expect(payload.filter((message) => message.role === 'system')).toHaveLength(1)
    expect(JSON.stringify(payload)).not.toContain('omitted')
    const preview = buildRequestPreview({
      transcript,
      user: '现在修 duration',
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
    })
    expect(preview.droppedMessages).toBe(0)
    expect(preview.droppedTurns).toBe(0)
    expect(preview.kept.some((line) => line.label === '上下文说明')).toBe(false)
  })

  it('tells the model how many earlier turns were omitted, without the omitted text', () => {
    const transcript: OaiMessage[] = [
      { role: 'user', content: '旧'.repeat(4000) },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c', type: 'function', function: { name: 'ax', arguments: '{"script":"ls"}' } }],
      },
      { role: 'tool', tool_call_id: 'c', content: `d src ${'旧'.repeat(4000)}` },
      { role: 'user', content: '中间一句' },
    ]
    const pending = pendingTranscript(transcript, '现在', [], 'test')
    const payload = fittedPayload(pending, 'default', 4096)
    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow: 4096,
    })
    expect(preview.droppedMessages).toBeGreaterThan(preview.droppedTurns)
    expect(preview.droppedTurns).toBeGreaterThan(0)
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(payload[1]?.role).toBe('system')
    const notice = String(payload[1]?.content)
    expect(notice).toContain('Earlier conversation was omitted to fit the context window')
    expect(notice).toContain(`${preview.droppedTurns} turn`)
    expect(notice).toContain(`${preview.droppedMessages} message`)
    expect(notice).toContain('You do not have that earlier history')
    expect(notice).toContain('Do not assume what you said or did')
    expect(notice).toContain('Re-read files or ask if you need it')
    expect(notice).toContain('The latest user message and the messages that remain are what you have.')
    expect(notice).not.toContain('旧')
    expect(notice).not.toContain('ls')
    expect(payload.at(-1)?.content).toBe('现在')
    expect(payload.slice(2).every((message) => message.role !== 'system')).toBe(true)
    expect(preview.kept[1]).toMatchObject({ role: 'system', label: '上下文说明' })
    expect(preview.kept.filter((line) => line.role !== 'system')).toHaveLength(
      pending.filter((message) => message.role !== 'system').length - preview.droppedMessages,
    )
    expect(preview.estimatedTokens).toBe(estimateMessages(payload))
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(previewSummary(preview)).toContain('略过')
    expect(previewSummary(preview)).toContain(String(preview.droppedMessages))
    expect(JSON.stringify(pending)).not.toContain('omitted')
  })

  it('keeps an image turn and still names the omitted text', () => {
    const picture = `data:image/png;base64,${'C'.repeat(2000)}`
    const image: OaiMessage = {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: picture } },
      ],
    }
    const transcript: OaiMessage[] = [{ role: 'user', content: '旧'.repeat(12_000) }, image]
    const payload = fittedPayload(
      pendingTranscript(transcript, '现在', [], 'deepseek/deepseek-v4.1-flash'),
      'default',
      8192,
    )
    expect(payload.some((message) => JSON.stringify(message.content).includes(picture))).toBe(true)
    expect(payload.at(-1)?.content).toBe('现在')
    const notice = String(payload[1]?.content)
    expect(notice).toContain('omitted')
    expect(notice).not.toContain(picture)
    expect(notice).not.toContain('旧')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(8192))
    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'deepseek/deepseek-v4.1-flash',
      contextWindow: 8192,
    })
    expect(preview.droppedMessages).toBeGreaterThan(0)
    expect(preview.kept.some((line) => line.label === '上下文说明')).toBe(true)
    expect(preview.kept.some((line) => line.label.includes('图片'))).toBe(true)
  })

  it('refits with room reserved for the notice when leftover slack is too small', () => {
    const contextWindow = 32_768
    const budget = promptBudget(contextWindow)
    const systemCost = estimateMessages([{ role: 'system', content: systemPrompt() }])
    const newest: OaiMessage = { role: 'user', content: '现在' }
    const newestCost = estimateMessages([newest])
    const probe = fittedPayload(
      [{ role: 'user', content: '旧'.repeat(40_000) }, { role: 'user', content: '现在' }],
      'default',
      contextWindow,
    )
    const probeNotice = probe[1]
    expect(probeNotice?.role).toBe('system')
    const noticeCost = estimateMessages([probeNotice ?? { role: 'system', content: '' }])
    const fillerCost = budget - systemCost - newestCost - (noticeCost - 1)
    expect(fillerCost).toBeGreaterThan(noticeCost)
    const filler = userCosting(fillerCost)
    expect(estimateMessages([filler])).toBe(fillerCost)
    const old: OaiMessage = { role: 'user', content: '旧'.repeat(500) }
    const transcript = [old, filler, newest]
    const full: OaiMessage[] = [{ role: 'system', content: systemPrompt() }, ...transcript]
    const bare = fitMessages(full, budget)
    expect(bare.some((message) => message.content === filler.content)).toBe(true)
    expect(estimateMessages(bare) + noticeCost).toBeGreaterThan(budget)
    const payload = fittedPayload(transcript, 'default', contextWindow)
    expect(payload.some((message) => message.content === filler.content)).toBe(false)
    expect(payload.some((message) => message.content === old.content)).toBe(false)
    expect(payload.at(-1)).toEqual(newest)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(budget)
    const notice = String(payload[1]?.content)
    expect(notice).toContain('2 turns')
    expect(notice).toContain('2 messages')
    expect(notice).not.toContain('旧')
    expect(notice).not.toContain(filler.content.slice(0, 40))
  })

  it('omits a verification notice when nothing was recorded', () => {
    const pending = pendingTranscript([{ role: 'user', content: '先看测试' }], '现在', [], 'test')
    const plain = fittedPayload(pending, 'default', 32_768)
    expect(fittedPayload(pending, 'default', 32_768, null)).toEqual(plain)
    expect(fittedPayload(pending, 'default', 32_768, emptyVerification())).toEqual(plain)
    expect(fittedPayload(pending, 'default', 32_768, { ...emptyVerification(), editEpoch: 4 })).toEqual(plain)
    expect(JSON.stringify(plain)).not.toContain('Current verification evidence')
    const preview = buildRequestPreview({
      transcript: [{ role: 'user', content: '先看测试' }],
      user: '现在',
      model: 'test',
      contextWindow: 32_768,
      verification: emptyVerification(),
    })
    expect(preview.kept.some((line) => line.label === '验证证据')).toBe(false)
    expect(preview.estimatedTokens).toBe(estimateMessages(plain))
  })

  it('describes the same evidence the status bar shows, without output or base64', () => {
    const freshPass = noticeOf(evidence('npm test', 0, { fresh: true }))
    expect(freshPass).toContain('the test command "npm test" passed with exit 0')
    expect(freshPass).toContain('This is current evidence that this test command passed.')
    expect(freshPass).not.toContain('does not prove')
    expect(freshPass).not.toContain('not test evidence')

    const freshFail = noticeOf(evidence('npx vitest run', 2, { fresh: true }))
    expect(freshFail).toContain('the test command "npx vitest run" failed with exit 2')
    expect(freshFail).toContain('This is current evidence that this test command failed.')
    expect(freshFail).not.toContain('passed')
    expect(freshFail).not.toContain('does not prove')

    const stale = noticeOf(evidence('py -m pytest', 0, { fresh: false }))
    expect(stale).toContain('the test command "py -m pytest" previously exited 0')
    expect(stale).toContain('does not prove the current files')
    expect(stale).toContain('Re-run the project\'s test if you need current evidence.')
    expect(stale).not.toContain('current evidence that this test command passed')
    expect(stale).not.toContain('failed')

    const other = noticeOf(evidence('echo hi', 0))
    expect(other).toContain('the command "echo hi" exited 0')
    expect(other).toContain('not a test command')
    expect(other).toContain('not test evidence')
    expect(other).not.toContain('passed')
    expect(other).not.toContain('test command "echo hi"')

    const rejected = noticeOf(evidence('npm test', 7, { disposition: 'rejected' }))
    expect(rejected).toContain('the command "npm test" was rejected and did not complete')
    expect(rejected).toContain('This is not test evidence.')
    expect(rejected).not.toContain('7')
    expect(rejected).not.toContain('passed')
    expect(rejected).not.toContain('failed')

    const aborted = noticeOf(evidence('cargo test', 1, { disposition: 'aborted' }))
    expect(aborted).toContain('the command "cargo test" was aborted and did not complete')
    expect(aborted).toContain('This is not test evidence.')
    expect(aborted).not.toContain('failed')

    const stillTheTest = noticeOf(evidence('echo later', 1, { disposition: 'rejected', fresh: true, testCommand: 'npm test', testCode: 0 }))
    expect(stillTheTest).toContain('the test command "npm test" passed with exit 0')
    expect(stillTheTest).not.toContain('echo later')
    expect(stillTheTest).not.toContain('rejected')

    const staleBeatsAbort = noticeOf(evidence('npm test', 1, { disposition: 'aborted', fresh: false, testCommand: 'npm test', testCode: 0 }))
    expect(staleBeatsAbort).toContain('previously exited 0')
    expect(staleBeatsAbort).toContain('does not prove the current files')
    expect(staleBeatsAbort).not.toContain('aborted')

    for (const text of [freshPass, freshFail, stale, other, rejected, aborted, stillTheTest, staleBeatsAbort]) {
      expect(text.startsWith('Current verification evidence')).toBe(true)
      expect(text).not.toContain('secret-output')
      expect(text).not.toContain('base64')
      expect(text).not.toContain('LEAK')
    }
  })

  it('keeps the notice short and leaves the system prompt unchanged', () => {
    const command = `npm test data:image/png;base64,${'B'.repeat(80)} ${'x'.repeat(180)}`
    const payload = fittedPayload(
      [{ role: 'user', content: '现在' }],
      'frontend',
      8192,
      evidence(command, 0, { fresh: true }),
    )
    expect(payload[0]?.content).toBe(systemPrompt('frontend'))
    const notice = String(payload[1]?.content)
    expect(payload[1]?.role).toBe('system')
    expect(notice).toContain('npm test [data]')
    expect(notice).not.toContain('base64')
    expect(notice).not.toContain('x'.repeat(180))
    expect(notice.endsWith('…') || notice.includes('…')).toBe(true)
    expect(payload[2]?.content).toBe('现在')
    expect(payload.slice(2).every((message) => message.role !== 'system')).toBe(true)

    const blank = noticeOf(evidence('  \n\t ', 0, { fresh: true }))
    expect(blank).toContain('(empty command)')

    const source = [{ role: 'user' as const, content: '现在' }]
    const snapshot = source.map((message) => ({ ...message }))
    fittedPayload(source, 'default', 8192, evidence('npm test', 0, { fresh: true }))
    expect(source).toEqual(snapshot)
    expect(JSON.stringify(source)).not.toContain('Current verification evidence')
  })

  it('counts the verification notice in the preview and labels it', () => {
    const transcript: OaiMessage[] = [{ role: 'user', content: '先看测试' }]
    const verification = evidence('npm test', 0, { fresh: true })
    const preview = buildRequestPreview({
      transcript,
      user: '现在修 duration',
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
      verification,
    })
    const bare = buildRequestPreview({
      transcript,
      user: '现在修 duration',
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
    })
    expect(preview.droppedMessages).toBe(0)
    expect(preview.droppedTurns).toBe(0)
    expect(preview.kept.map((line) => line.label)).toEqual(['系统提示', '验证证据', '先看测试', '现在修 duration'])
    expect(preview.kept[0]?.role).toBe('system')
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(preview.estimatedTokens).toBeGreaterThan(bare.estimatedTokens)
    expect(preview.estimatedTokens - bare.estimatedTokens).toBe(preview.kept[1]?.tokens)
    expect(JSON.stringify(preview)).not.toContain('base64')
    expect(JSON.stringify(preview)).not.toContain('secret-output')
    expect(JSON.stringify(preview)).not.toContain('LEAK')
  })

  it('reserves room for verification evidence and reports the omission that is sent', () => {
    const contextWindow = 32_768
    const budget = promptBudget(contextWindow)
    const verification = evidence('npm test', 1, { fresh: true })
    const probe = fittedPayload([], 'default', contextWindow, verification)
    const evidenceMessage = probe[1]
    expect(evidenceMessage?.role).toBe('system')
    const evidenceCost = estimateMessages([evidenceMessage ?? { role: 'system', content: '' }])
    const systemCost = estimateMessages([{ role: 'system', content: systemPrompt() }])
    const newest: OaiMessage = { role: 'user', content: '现在' }
    const oldCost = budget - systemCost - estimateMessages([newest])
    expect(oldCost).toBeGreaterThan(evidenceCost)
    const old = userCosting(oldCost)
    const bare = fittedPayload([old, newest], 'default', contextWindow)
    expect(bare.some((message) => message.content === old.content)).toBe(true)
    expect(bare.some((message) => message.role === 'system' && String(message.content).includes('omitted'))).toBe(false)

    const payload = fittedPayload([old, newest], 'default', contextWindow, verification)
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(String(payload[1]?.content)).toContain('Earlier conversation was omitted to fit the context window')
    expect(String(payload[1]?.content)).toContain('1 turn')
    expect(String(payload[1]?.content)).toContain('1 message')
    expect(String(payload[2]?.content)).toContain('the test command "npm test" failed with exit 1')
    expect(String(payload[2]?.content)).not.toContain('secret-output')
    expect(payload.at(-1)).toEqual(newest)
    expect(payload.some((message) => message.content === old.content)).toBe(false)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(budget)

    const preview = buildRequestPreview({
      transcript: [old],
      user: '现在',
      model: 'test',
      contextWindow,
      verification,
    })
    expect(preview.droppedMessages).toBe(1)
    expect(preview.droppedTurns).toBe(1)
    expect(preview.kept[1]).toMatchObject({ role: 'system', label: '上下文说明' })
    expect(preview.kept[2]).toMatchObject({ role: 'system', label: '验证证据' })
    expect(preview.kept.at(-1)?.label).toContain('现在')
    expect(preview.estimatedTokens).toBe(estimateMessages(payload))
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(JSON.stringify(preview)).not.toContain('base64')
    expect(JSON.stringify(preview)).not.toContain(old.content.slice(0, 40))
  })

  it('keeps an image turn while fitting both notices', () => {
    const picture = `data:image/png;base64,${'C'.repeat(2000)}`
    const image: OaiMessage = {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: picture } },
      ],
    }
    const transcript: OaiMessage[] = [{ role: 'user', content: '旧'.repeat(12_000) }, image]
    const verification = evidence('npm test', 0, { fresh: false })
    const payload = fittedPayload(
      pendingTranscript(transcript, '现在', [], 'deepseek/deepseek-v4.1-flash'),
      'default',
      16_384,
      verification,
    )
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(String(payload[1]?.content)).toContain('Earlier conversation was omitted')
    expect(String(payload[2]?.content)).toContain('does not prove the current files')
    expect(String(payload[1]?.content)).not.toContain(picture)
    expect(String(payload[2]?.content)).not.toContain(picture)
    expect(String(payload[2]?.content)).not.toContain('base64')
    expect(payload.some((message) => JSON.stringify(message.content).includes(picture))).toBe(true)
    expect(payload.at(-1)?.content).toBe('现在')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(16_384))
    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'deepseek/deepseek-v4.1-flash',
      contextWindow: 16_384,
      verification,
    })
    expect(preview.droppedMessages).toBeGreaterThan(0)
    expect(preview.kept.some((line) => line.label === '上下文说明')).toBe(true)
    expect(preview.kept.some((line) => line.label === '验证证据')).toBe(true)
    expect(preview.kept.some((line) => line.label.includes('图片'))).toBe(true)
    expect(preview.estimatedTokens).toBe(estimateMessages(payload))
    expect(JSON.stringify(preview)).not.toContain('base64')
  })
})

function userCosting(tokens: number): OaiMessage {
  return { role: 'user', content: 'a'.repeat((tokens - 4) * 4) }
}

const LEAK = 'LEAK data:image/png;base64,AAAA secret-output'

function evidence(
  command: string,
  code: number,
  options: { fresh?: boolean; disposition?: CommandDisposition; testCommand?: string; testCode?: number } = {},
): VerificationState {
  const disposition = options.disposition ?? 'ran'
  const lastCommand = { command, code, outputExcerpt: LEAK, at: 5, disposition }
  if (options.fresh == null && options.testCommand == null) return { editEpoch: 1, lastCommand, lastTest: null }
  const testCommand = options.testCommand ?? command
  const testCode = options.testCode ?? code
  return {
    editEpoch: 1,
    lastCommand,
    lastTest: {
      command: testCommand,
      code: testCode,
      outputExcerpt: LEAK,
      at: 5,
      disposition: 'ran',
      fresh: options.fresh !== false,
    },
  }
}

function noticeOf(state: VerificationState): string {
  const payload = fittedPayload([{ role: 'user', content: '现在' }], 'default', 32_768, state)
  expect(payload[0]?.content).toBe(systemPrompt())
  expect(payload[1]?.role).toBe('system')
  return String(payload[1]?.content)
}
