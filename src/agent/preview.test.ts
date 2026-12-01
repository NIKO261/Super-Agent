import { describe, expect, it } from 'vitest'
import { emptyVerification, noteWorkspaceEdit, recordExec, type CommandDisposition, type CommandEvidence, type VerificationState } from '../model/verification'
import { UNSAVED_PATH_LIMIT } from './unsaved'
import type { OaiMessage } from './openai'
import { AX_LIMITS, clipFailedWithin, clipLine, splitLines } from '../ax/text'
import { systemPrompt, userContent } from './prompt'
import { BUDGET_NOTICE_PREFIX, MEANINGFUL_FOLLOW_UP_TOKENS } from './budget'
import { MAX_ROUNDS, TOOL_ROUND_NOTICE_PREFIX, toolRoundNotice } from './rounds'
import { estimateMessages, fitMessages, formatTokens, overflowPromptBudget, promptBudget } from './usage'
import { MENTION_INLINE_LINES, OMISSION_DIGEST_ITEMS, OMISSION_TASK_CHARS, OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS, OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS, OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS, OVERFLOW_TOOL_RESULT_KEEP_CHARS, OVERFLOW_USER_TEXT_KEEP_CHARS, TOOL_RESULT_KEEP_CHARS, buildRequestPreview, contextNotes, fittedPayload, mentionFileNote, messageLabel, overflowPayloadFit, pendingTranscript, previewSummary } from './preview'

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
    expect(preview.kept.map((line) => line.role)).toEqual(['system', 'system', 'user', 'assistant', 'user'])
    expect(preview.kept[0]?.label).toBe('系统提示')
    expect(preview.kept[1]?.label).toBe('轮次')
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
    expect(wide.kept.map((line) => line.role)).toEqual(['system', 'system', 'user', 'assistant', 'tool', 'user', 'user'])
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
    expect(contextNotes({ selection: null, activePath: null, mentions: [{ path: 'big.js', content: long }] })[0])
      .toBe(mentionExcerpt('big.js', 90, () => 'x', 40, 51))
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
    const history = fitMessages(
      [{ role: 'system', content: systemPrompt() }, ...pending],
      promptBudget(32_768),
    )
    expect(payload).toEqual([
      history[0],
      { role: 'system', content: toolRoundNotice() },
      ...history.slice(1),
    ])
    expect(payload.filter((message) => message.role === 'system')).toHaveLength(2)
    expect(JSON.stringify(payload)).not.toContain('omitted')
    expect(JSON.stringify(payload)).not.toContain('Omitted prefix')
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

  it('tells the model how many earlier turns were omitted, with a clipped digest', () => {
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
    expect(notice).toContain('Omitted prefix, rebuilt for this request only.')
    expect(notice).toContain(`user: ${'旧'.repeat(OMISSION_TASK_CHARS)}…`)
    expect(notice).not.toContain('旧'.repeat(OMISSION_TASK_CHARS + 1))
    expect(notice).not.toContain('ls')
    expect(notice).not.toContain('d src')
    expect(payload.at(-1)?.content).toBe('现在')
    expect(String(payload[2]?.content)).toBe(toolRoundNotice())
    expect(payload.slice(3).every((message) => message.role !== 'system')).toBe(true)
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
    expect(notice).not.toContain('base64')
    expect(notice).toContain(`user: ${'旧'.repeat(OMISSION_TASK_CHARS)}…`)
    expect(notice).not.toContain('旧'.repeat(OMISSION_TASK_CHARS + 1))
    expect(notice).not.toContain('看图')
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
    expect(notice).toContain(`user: ${'旧'.repeat(OMISSION_TASK_CHARS)}…`)
    expect(notice).toContain(`user: ${'a'.repeat(OMISSION_TASK_CHARS)}…`)
    expect(notice).not.toContain('旧'.repeat(OMISSION_TASK_CHARS + 1))
    expect(notice).not.toContain('a'.repeat(OMISSION_TASK_CHARS + 1))
    expect(notice).not.toContain(filler.content)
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

  it('describes the same evidence the status bar shows, and redacts a fresh failure clip', () => {
    const freshPass = noticeOf(evidence('npm test', 0, { fresh: true }))
    expect(freshPass).toContain('the test command "npm test" passed with exit 0')
    expect(freshPass).toContain('This is current evidence that this test command passed.')
    expect(freshPass).not.toContain('does not prove')
    expect(freshPass).not.toContain('not test evidence')
    expect(freshPass).not.toContain('Incomplete output clip')

    const freshFail = noticeOf(evidence('npx vitest run', 2, { fresh: true }))
    expect(freshFail).toContain('the test command "npx vitest run" failed with exit 2')
    expect(freshFail).toContain('This is current evidence that this test command failed.')
    expect(freshFail).toContain('Incomplete output clip, not the full log (exit code is the only verdict):')
    expect(freshFail).toContain('LEAK [data] secret-output')
    expect(freshFail).not.toContain('passed')
    expect(freshFail).not.toContain('does not prove')
    expect(freshFail).not.toContain('not a test command')
    expect(freshFail).not.toContain('base64')
    expect(freshFail).not.toContain('data:')
    expect(freshFail).not.toContain(LEAK)

    const stale = noticeOf(evidence('py -m pytest', 0, { fresh: false }))
    expect(stale).toContain('the test command "py -m pytest" previously exited 0')
    expect(stale).toContain('does not prove the current files')
    expect(stale).toContain('Re-run the project\'s test if you need current evidence.')
    expect(stale).toContain('Unsaved editor buffers may be listed in the separate unsaved notice.')
    expect(stale).not.toContain('# +')
    expect(stale).not.toContain('src/')
    expect(stale).not.toContain('current evidence that this test command passed')
    expect(stale).not.toContain('failed')
    expect(stale).not.toContain('Incomplete output clip')

    const other = noticeOf(evidence('echo hi', 0))
    expect(other).toContain('the command "echo hi" exited 0')
    expect(other).toContain('not a test command')
    expect(other).toContain('not test evidence')
    expect(other).not.toContain('passed')
    expect(other).not.toContain('test command "echo hi"')
    expect(other).not.toContain('Incomplete output clip')

    const rejected = noticeOf(evidence('npm test', 7, { disposition: 'rejected' }))
    expect(rejected).toContain('the command "npm test" was rejected and did not complete')
    expect(rejected).toContain('This is not test evidence.')
    expect(rejected).not.toContain('7')
    expect(rejected).not.toContain('passed')
    expect(rejected).not.toContain('failed')
    expect(rejected).not.toContain('Incomplete output clip')

    const aborted = noticeOf(evidence('cargo test', 1, { disposition: 'aborted' }))
    expect(aborted).toContain('the command "cargo test" was aborted and did not complete')
    expect(aborted).toContain('This is not test evidence.')
    expect(aborted).not.toContain('failed')
    expect(aborted).not.toContain('Incomplete output clip')

    const stillTheTest = noticeOf(evidence('echo later', 1, { disposition: 'rejected', fresh: true, testCommand: 'npm test', testCode: 0 }))
    expect(stillTheTest).toContain('the test command "npm test" passed with exit 0')
    expect(stillTheTest).not.toContain('echo later')
    expect(stillTheTest).not.toContain('rejected')
    expect(stillTheTest).not.toContain('Incomplete output clip')

    const staleBeatsAbort = noticeOf(evidence('npm test', 1, { disposition: 'aborted', fresh: false, testCommand: 'npm test', testCode: 0 }))
    expect(staleBeatsAbort).toContain('previously exited 0')
    expect(staleBeatsAbort).toContain('does not prove the current files')
    expect(staleBeatsAbort).toContain('Unsaved editor buffers may be listed in the separate unsaved notice.')
    expect(staleBeatsAbort).not.toContain('aborted')
    expect(staleBeatsAbort).not.toContain('Incomplete output clip')
    expect(staleBeatsAbort).not.toContain('# +')

    for (const text of [freshPass, stale, other, rejected, aborted, stillTheTest, staleBeatsAbort]) {
      expect(text.startsWith('Current verification evidence')).toBe(true)
      expect(text).not.toContain('secret-output')
      expect(text).not.toContain('base64')
      expect(text).not.toContain('LEAK')
    }
    expect(freshFail.startsWith('Current verification evidence')).toBe(true)
  })

  it('describes a timeout or other throw without an exit code, and clips only captured output', () => {
    const passed = recordExec(emptyVerification(), { command: 'npm test', code: 0, output: 'ok', now: 1 })
    const timed = recordExec(passed, {
      command: 'npm test',
      code: 1,
      output: noticeFailureLog('Error: boom api_key=supersecretvalue data:image/png;base64,AAAA'),
      disposition: 'timedOut',
      now: 2,
    })
    const source = [{ role: 'user' as const, content: '现在' }]
    const snapshot = source.map((message) => ({ ...message }))
    const notice = noticeOf(timed)
    expect(source).toEqual(snapshot)
    expect(JSON.stringify(source)).not.toContain('Current verification evidence')
    expect(notice.startsWith('Current verification evidence')).toBe(true)
    expect(notice).toContain('the command "npm test" timed out and did not complete')
    expect(notice).toContain('This is not evidence the tests passed.')
    expect(notice).toContain('Incomplete output clip, not the full log:')
    expect(notice).toContain('Error: boom [secret] [data]')
    expect(notice).not.toContain('exit code is the only verdict')
    expect(notice).not.toContain('failed with exit')
    expect(notice).not.toContain('exit 1')
    expect(notice).not.toContain('passed with exit 0')
    expect(notice).not.toContain('was aborted')
    expect(notice).not.toContain('supersecretvalue')
    expect(notice).not.toContain('base64')
    expect(notice).not.toContain('data:image')
    expect(notice).not.toContain('ONLY-IN-THE-MIDDLE')

    const bare = noticeOf(recordExec(emptyVerification(), { command: 'npm test', code: 1, disposition: 'timedOut', output: '' }))
    expect(bare).toContain('the command "npm test" timed out and did not complete')
    expect(bare).toContain('This is not evidence the tests passed.')
    expect(bare).not.toContain('Incomplete output clip')
    expect(bare).not.toContain('exit')

    const secretOnly = noticeOf(recordExec(emptyVerification(), {
      command: 'npm test',
      code: 1,
      disposition: 'timedOut',
      output: 'api_key=supersecretvalue',
    }))
    expect(secretOnly).toContain('Incomplete output clip, not the full log: [secret]')
    expect(secretOnly).not.toContain('supersecretvalue')
    expect(secretOnly).not.toContain('exit code is the only verdict')
    expect(secretOnly).not.toContain('exit 1')

    const besidePass = noticeOf(recordExec(passed, { command: 'cargo build', code: 1, disposition: 'timedOut', output: 'Error: boom', now: 4 }))
    expect(besidePass).toContain('the test command "npm test" passed with exit 0')
    expect(besidePass).toContain('This is current evidence that this test command passed.')
    expect(besidePass).toContain('The command "cargo build" timed out and did not complete. This is not a test command and is not test evidence.')
    expect(besidePass).toContain('Incomplete output clip, not the full log: Error: boom')
    expect(besidePass.indexOf('the test command "npm test"')).toBeLessThan(besidePass.indexOf('The command "cargo build"'))
    expect(besidePass.match(/Current verification evidence/g)).toHaveLength(1)
    expect(besidePass).not.toContain('the test command "cargo build"')
    expect(besidePass).not.toContain('failed with exit')
    expect(besidePass).not.toContain('exit 1')
    expect(besidePass).not.toContain('exit code is the only verdict')
    expect(besidePass).not.toContain('This is not evidence the tests passed.')

    const build = noticeOf(recordExec(emptyVerification(), { command: 'cargo build', code: 1, disposition: 'timedOut', output: '' }))
    expect(build).toContain('the command "cargo build" timed out and did not complete')
    expect(build).toContain('This is not evidence the tests passed.')
    expect(build).not.toContain('the test command')
    expect(build).not.toContain('Incomplete output clip')

    const spawned = noticeOf(recordExec(passed, {
      command: 'npm test',
      code: 1,
      disposition: 'incomplete',
      output: 'not a directory',
      now: 3,
    }))
    expect(spawned).toContain('the command "npm test" did not complete. This is not evidence the tests passed.')
    expect(spawned).toContain('Incomplete output clip, not the full log: not a directory')
    expect(spawned).not.toContain('timed out')
    expect(spawned).not.toContain('aborted')
    expect(spawned).not.toContain('failed with exit')
    expect(spawned).not.toContain('passed with exit 0')
  })

  it('mentions a later unfinished command beside an earlier test, and still reserves its room', () => {
    const incomplete = noticeOf(evidence('npx tsc -b', 1, {
      disposition: 'incomplete',
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 1,
      commandAt: 6,
      outputExcerpt: 'ok',
      commandExcerpt: 'not a directory',
    }))
    expect(incomplete).toContain('the test command "npm test" passed with exit 0')
    expect(incomplete).toContain('The command "npx tsc -b" did not complete. This is not a test command and is not test evidence.')
    expect(incomplete).toContain('Incomplete output clip, not the full log: not a directory')
    expect(incomplete.indexOf('the test command "npm test"')).toBeLessThan(incomplete.indexOf('The command "npx tsc -b"'))
    expect(incomplete.match(/Current verification evidence/g)).toHaveLength(1)
    const incompleteFollow = incomplete.slice(incomplete.indexOf('The command "npx tsc -b"'))
    expect(incompleteFollow).not.toContain('timed out')
    expect(incompleteFollow).not.toContain('failed with exit')
    expect(incompleteFollow).not.toContain('exit 1')
    expect(incompleteFollow).not.toContain('the test command')
    expect(incompleteFollow).not.toContain('Current verification evidence')

    for (const commandExcerpt of ['', ' \n\t ', 'api_key=supersecretvalue']) {
      const quiet = noticeOf(evidence('cargo build', 1, {
        disposition: 'timedOut',
        fresh: true,
        testCommand: 'npm test',
        testCode: 0,
        testAt: 1,
        commandAt: 4,
        outputExcerpt: 'unused test output',
        commandExcerpt,
      }))
      expect(quiet).toContain('the test command "npm test" passed with exit 0')
      expect(quiet).toContain('The command "cargo build" timed out and did not complete. This is not a test command and is not test evidence.')
      expect(quiet).not.toContain('failed with exit')
      expect(quiet).not.toContain('exit 1')
      expect(quiet).not.toContain('unused test output')
      expect(quiet).not.toContain('supersecretvalue')
      expect(quiet).not.toContain('exit code is the only verdict')
      if (commandExcerpt.trim()) {
        expect(quiet).toContain('Incomplete output clip, not the full log: [secret]')
      } else {
        expect(quiet).not.toContain('Incomplete output clip')
      }
    }

    const codedZero = noticeOf(evidence('cargo build', 0, {
      disposition: 'timedOut',
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 1,
      commandAt: 5,
      commandExcerpt: '',
    }))
    expect(codedZero).toContain('The command "cargo build" timed out and did not complete. This is not a test command and is not test evidence.')
    expect(codedZero).not.toContain('exited 0')
    expect(codedZero).not.toContain('Incomplete output clip')

    const hidden = noticeOf(evidence(`cargo build data:image/png;base64,${'B'.repeat(24)}`, 1, {
      disposition: 'timedOut',
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 1,
      commandAt: 4,
      commandExcerpt: 'Error: boom',
    }))
    expect(hidden).toContain('The command "cargo build [data]" timed out and did not complete. This is not a test command and is not test evidence.')
    expect(hidden).toContain('Incomplete output clip, not the full log: Error: boom')
    expect(hidden).not.toContain('base64')
    expect(hidden).not.toContain('B'.repeat(24))

    const log = noticeFailureLog('Error: boom api_key=supersecretvalue')
    const long = noticeOf(evidence('cargo build', 1, {
      disposition: 'timedOut',
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 1,
      commandAt: 4,
      commandExcerpt: log,
    }))
    expect(long).toContain('Error: boom [secret]')
    expect(long).not.toContain('ONLY-IN-THE-MIDDLE')
    expect(long).not.toContain('supersecretvalue')
    expect(long).not.toContain('exit code is the only verdict')
    expect(long).not.toContain('failed with exit')

    const failedThen = noticeOf(evidence('cargo build', 1, {
      disposition: 'timedOut',
      fresh: true,
      testCommand: 'npm test',
      testCode: 2,
      testAt: 1,
      commandAt: 6,
      outputExcerpt: 'FAIL src/a.test.ts expected 1',
      commandExcerpt: 'Error: boom',
    }))
    expect(failedThen).toContain('the test command "npm test" failed with exit 2')
    expect(failedThen).toContain('This is current evidence that this test command failed.')
    expect(failedThen).toContain('Incomplete output clip, not the full log (exit code is the only verdict): FAIL src/a.test.ts expected 1')
    expect(failedThen).toContain('The command "cargo build" timed out and did not complete. This is not a test command and is not test evidence.')
    expect(failedThen).toContain('Incomplete output clip, not the full log: Error: boom')
    expect(failedThen.match(/Incomplete output clip/g)).toHaveLength(2)
    expect(failedThen.indexOf('FAIL src/a.test.ts')).toBeLessThan(failedThen.indexOf('The command "cargo build"'))
    const failedFollow = failedThen.slice(failedThen.indexOf('The command "cargo build"'))
    expect(failedFollow).not.toContain('failed with exit')
    expect(failedFollow).not.toContain('exit 1')
    expect(failedFollow).not.toContain('Current verification evidence')

    for (const disposition of ['rejected', 'aborted'] as const) {
      const skipped = noticeOf(evidence('cargo build', 1, {
        disposition,
        fresh: true,
        testCommand: 'npm test',
        testCode: 0,
        testAt: 2,
        commandAt: 9,
        commandExcerpt: LEAK,
      }))
      expect(skipped).toContain('the test command "npm test" passed with exit 0')
      expect(skipped).not.toContain('cargo build')
      expect(skipped).not.toContain(disposition)
      expect(skipped).not.toContain('timed out')
      expect(skipped).not.toContain('Incomplete output clip')
      expect(skipped).not.toContain('LEAK')
      expect(skipped).not.toContain('base64')
    }

    const sameTime = noticeOf(evidence('cargo build', 1, {
      disposition: 'timedOut',
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 4,
      commandAt: 4,
      commandExcerpt: 'Error: boom',
    }))
    expect(sameTime).toContain('the test command "npm test" passed with exit 0')
    expect(sameTime).not.toContain('cargo build')
    expect(sameTime).not.toContain('timed out')

    const staleThen = noticeOf(evidence('cargo build', 1, {
      disposition: 'timedOut',
      fresh: false,
      stalePaths: ['src/b.ts', 'src/a.ts'],
      testCommand: 'npm test',
      testCode: 0,
      testAt: 1,
      commandAt: 8,
      commandFresh: true,
      outputExcerpt: 'old passed FILE BODY',
      commandExcerpt: 'Error: boom api_key=supersecretvalue',
    }))
    expect(staleThen).toContain('the test command "npm test" previously exited 0')
    expect(staleThen).toContain('does not prove the current files, because files changed or unsaved buffers came after that run.')
    expect(staleThen).toContain('src/a.ts\nsrc/b.ts')
    expect(staleThen.indexOf('src/a.ts')).toBeLessThan(staleThen.indexOf('The command "cargo build"'))
    expect(staleThen).toContain('The command "cargo build" timed out and did not complete. This is not a test command and is not test evidence.')
    expect(staleThen).toContain('Incomplete output clip, not the full log: Error: boom [secret]')
    expect(staleThen).not.toContain('previously exited 1')
    expect(staleThen).not.toContain('The command "cargo build" previously exited')
    expect(staleThen).not.toContain('failed with exit')
    expect(staleThen).not.toContain('exit 1')
    expect(staleThen).not.toContain('current evidence that this test command passed')
    expect(staleThen).not.toContain('old passed')
    expect(staleThen).not.toContain('FILE BODY')
    expect(staleThen).not.toContain('supersecretvalue')
    expect(staleThen).not.toContain('exit code is the only verdict')
    expect(staleThen.match(/Current verification evidence/g)).toHaveLength(1)
    const staleFollow = staleThen.slice(staleThen.indexOf('The command "cargo build"'))
    expect(staleFollow).not.toContain('does not prove the current files')
    expect(staleFollow).not.toContain('previously exited')
    expect(staleFollow).not.toContain('passed')
    expect(staleFollow).not.toContain('failed')

    const editedCommand = noticeOf(evidence('cargo build', 1, {
      disposition: 'timedOut',
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 1,
      commandAt: 8,
      commandFresh: false,
      commandStalePaths: ['src/main.rs'],
      outputExcerpt: 'ok',
      commandExcerpt: 'Error: still there',
    }))
    expect(editedCommand).toContain('the test command "npm test" passed with exit 0')
    expect(editedCommand).toContain('This is current evidence that this test command passed.')
    expect(editedCommand).toContain('The command "cargo build" timed out and did not complete. This is not a test command and is not test evidence.')
    expect(editedCommand).toContain('Incomplete output clip, not the full log: Error: still there')
    expect(editedCommand).not.toContain('previously exited')
    expect(editedCommand).not.toContain('src/main.rs')
    expect(editedCommand).not.toContain('does not prove the current files')
    expect(editedCommand).not.toContain('failed with exit')
    expect(editedCommand).not.toContain('exit 1')

    const passed = recordExec(emptyVerification(), { command: 'npm test', code: 0, output: 'ok', now: 1 })
    const afterEdit = noteWorkspaceEdit(
      recordExec(passed, { command: 'cargo build', code: 1, disposition: 'timedOut', output: 'Error: boom', now: 4 }),
      'src/main.rs',
    )
    const afterEditNotice = noticeOf(afterEdit)
    expect(afterEdit.lastTest?.command).toBe('npm test')
    expect(afterEdit.lastTest?.fresh).toBe(false)
    expect(afterEdit.lastCommand?.disposition).toBe('timedOut')
    expect(afterEdit.lastCommand?.fresh).toBe(false)
    expect(afterEditNotice).toContain('the test command "npm test" previously exited 0')
    expect(afterEditNotice).toContain('src/main.rs')
    expect(afterEditNotice.indexOf('previously exited 0')).toBeLessThan(afterEditNotice.indexOf('The command "cargo build"'))
    expect(afterEditNotice).toContain('The command "cargo build" timed out and did not complete. This is not a test command and is not test evidence.')
    expect(afterEditNotice).toContain('Incomplete output clip, not the full log: Error: boom')
    expect(afterEditNotice).not.toContain('The command "cargo build" previously exited')
    expect(afterEditNotice).not.toContain('failed with exit')
    expect(afterEditNotice).not.toContain('exit 1')
    expect(afterEditNotice).not.toContain('current evidence that this test command passed')

    const laterTest = noticeOf(evidence('cargo test', 1, {
      disposition: 'timedOut',
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 1,
      commandAt: 8,
      commandExcerpt: 'should stay off this sentence',
    }))
    expect(laterTest).toContain('the test command "npm test" passed with exit 0')
    expect(laterTest).not.toContain('cargo test')
    expect(laterTest).not.toContain('timed out')
    expect(laterTest).not.toContain('should stay off this sentence')
    expect(laterTest).not.toContain('not a test command')

    const replaced = recordExec(passed, { command: 'cargo test', code: 1, disposition: 'timedOut', output: 'Error: boom', now: 4 })
    expect(replaced.lastTest?.command).toBe('cargo test')
    expect(replaced.lastTest).not.toBe(passed.lastTest)
    const replacedNotice = noticeOf(replaced)
    expect(replacedNotice).toContain('the command "cargo test" timed out and did not complete. This is not evidence the tests passed.')
    expect(replacedNotice).not.toContain('passed with exit 0')
    expect(replacedNotice).not.toContain('not a test command')
    expect(replacedNotice.match(/timed out/g)).toHaveLength(1)
    expect(replacedNotice.match(/Current verification evidence/g)).toHaveLength(1)

    const loop = noticeOf({
      editEpoch: 1,
      lastTest: {
        command: 'npm test',
        code: 0,
        outputExcerpt: 'ok',
        at: 1,
        disposition: 'ran',
        fresh: true,
      },
      lastCommand: {
        command: 'pytest',
        code: 1,
        outputExcerpt: 'stopped',
        at: 4,
        disposition: 'timedOut',
        fresh: true,
        pytestSources: { configAddopts: '--looponfail' },
      },
    })
    expect(loop).toContain('the test command "npm test" passed with exit 0')
    expect(loop).toContain('The command "pytest" timed out and did not complete. This is not a test command and is not test evidence.')
    expect(loop).toContain('Incomplete output clip, not the full log: stopped')
    expect(loop).not.toContain('the test command "pytest"')
    expect(loop).not.toContain('--looponfail')

    const contextWindow = 32_768
    const budget = promptBudget(contextWindow)
    const verification = evidence('cargo build', 1, {
      disposition: 'timedOut',
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 1,
      commandAt: 9,
      outputExcerpt: 'ok',
      commandExcerpt: LEAK,
    })
    const probe = fittedPayload([], 'default', contextWindow, verification)
    const evidenceMessage = probe[1]
    expect(evidenceMessage?.role).toBe('system')
    expect(String(evidenceMessage?.content)).toContain('timed out and did not complete')
    expect(String(evidenceMessage?.content)).toContain('Incomplete output clip')
    const evidenceCost = estimateMessages([evidenceMessage ?? { role: 'system', content: '' }])
    const quietVerification = evidence('cargo build', 1, {
      disposition: 'timedOut',
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 1,
      commandAt: 9,
      outputExcerpt: 'ok',
      commandExcerpt: '',
    })
    const quietCost = estimateMessages([fittedPayload([], 'default', contextWindow, quietVerification)[1] ?? { role: 'system', content: '' }])
    expect(evidenceCost).toBeGreaterThan(quietCost)
    const systemCost = estimateMessages([{ role: 'system', content: systemPrompt() }])
    const roundsCost = estimateMessages([{ role: 'system', content: toolRoundNotice() }])
    const newest: OaiMessage = { role: 'user', content: '现在' }
    const oldCost = budget - systemCost - roundsCost - estimateMessages([newest])
    expect(oldCost).toBeGreaterThan(evidenceCost)
    const old = userCosting(oldCost)
    const bare = fittedPayload([old, newest], 'default', contextWindow)
    expect(bare.some((message) => message.content === old.content)).toBe(true)
    const source = [{ role: 'user' as const, content: '现在' }]
    const snapshot = source.map((message) => ({ ...message }))
    const payload = fittedPayload([old, newest], 'default', contextWindow, verification)
    fittedPayload(source, 'default', contextWindow, verification)
    expect(source).toEqual(snapshot)
    expect(JSON.stringify(source)).not.toContain('Current verification evidence')
    expect(JSON.stringify(source)).not.toContain('cargo build')
    expect(String(payload[2]?.content)).toContain('the test command "npm test" passed with exit 0')
    expect(String(payload[2]?.content)).toContain('The command "cargo build" timed out and did not complete')
    expect(String(payload[2]?.content)).toContain('This is not a test command and is not test evidence.')
    expect(String(payload[2]?.content)).toContain('LEAK [data] secret-output')
    expect(String(payload[2]?.content)).not.toContain('failed with exit')
    expect(String(payload[2]?.content)).not.toContain('exit 1')
    expect(payload.at(-1)).toEqual(newest)
    expect(payload.some((message) => message.content === old.content)).toBe(false)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(budget)
    expect(JSON.stringify(payload)).not.toContain(LEAK)
    expect(JSON.stringify(payload)).not.toContain('base64')
    expect(JSON.stringify(payload)).not.toContain('AAAA')
  })

  it('names the paths that staled a test, caps the list at 12, and leaves the transcript alone', () => {
    const named = noticeOf(evidence('npm test', 0, {
      fresh: false,
      stalePaths: ['src/b.ts', 'src/a.ts', 'src/b.ts'],
      outputExcerpt: 'FILE BODY secret-output',
    }))
    expect(named).toContain('the test command "npm test" previously exited 0')
    expect(named).toContain('does not prove the current files, because files changed or unsaved buffers came after that run.')
    expect(named).toContain("Re-run the project's test if you need current evidence.")
    expect(named).toContain('src/a.ts\nsrc/b.ts')
    expect(named).not.toContain('Unsaved editor buffers may be listed')
    expect(named).not.toContain('# +')
    expect(named).not.toContain('FILE BODY')
    expect(named).not.toContain('secret-output')
    expect(named).not.toContain('current evidence that this test command passed')
    expect(named).not.toContain('Incomplete output clip')

    const source = [{ role: 'user' as const, content: '现在' }]
    const snapshot = source.map((message) => ({ ...message }))
    const state = evidence('npm test', 0, { fresh: false, stalePaths: ['src/a.ts'], outputExcerpt: 'FILE BODY' })
    const payload = fittedPayload(source, 'default', 32_768, state)
    expect(source).toEqual(snapshot)
    expect(JSON.stringify(source)).not.toContain('Current verification evidence')
    expect(JSON.stringify(source)).not.toContain('src/a.ts')
    expect(JSON.stringify(source)).not.toContain('FILE BODY')
    expect(String(payload[1]?.content)).toContain('src/a.ts')
    expect(String(payload[1]?.content)).not.toContain('FILE BODY')

    const many = Array.from({ length: 20 }, (_, index) => `p${String(index).padStart(2, '0')}.ts`)
    const hidden = many.length - UNSAVED_PATH_LIMIT
    const tail = Math.ceil(UNSAVED_PATH_LIMIT / 2)
    const head = UNSAVED_PATH_LIMIT - tail
    const capped = noticeOf(evidence('npm test', 1, { fresh: false, stalePaths: [...many].reverse(), outputExcerpt: 'FILE BODY' }))
    expect(capped).toContain('previously exited 1')
    expect(capped).toContain('does not prove the current files')
    const lines = capped.split('\n')
    const start = lines.indexOf(many[0]!)
    expect(start).toBeGreaterThan(0)
    expect(lines.slice(start, start + head)).toEqual(many.slice(0, head))
    expect(lines[start + head]).toBe(`# +${hidden}`)
    expect(lines.slice(start + head + 1, start + head + 1 + tail)).toEqual(many.slice(many.length - tail))
    expect(capped).toContain('The # +N line counts paths left out of this list.')
    expect(capped).toContain("Re-run the project's test if you need current evidence.")
    for (const path of many.slice(head, many.length - tail)) expect(capped).not.toContain(path)
    expect(capped).not.toContain('FILE BODY')
    expect(capped).not.toContain('Incomplete output clip')
    expect(capped).not.toContain('Unsaved editor buffers may be listed')
  })

  it('drops a stale command failure clip and names the paths that came after', () => {
    const leak = 'error[E0425]: cannot find value `missing` FILE BODY secret-output'
    const named = noticeOf(evidence('cargo build', 1, {
      commandFresh: false,
      commandStalePaths: ['src/b.rs', 'src/a.rs', 'src/b.rs'],
      outputExcerpt: leak,
    }))
    expect(named).toContain('the command "cargo build" previously exited 1')
    expect(named).toContain('does not prove the current files, because files changed or unsaved buffers came after that run.')
    expect(named).toContain('This is not a test command and is not test evidence.')
    expect(named).toContain('src/a.rs\nsrc/b.rs')
    expect(named).not.toContain('the command "cargo build" exited 1')
    expect(named).not.toContain('Incomplete output clip')
    expect(named).not.toContain('FILE BODY')
    expect(named).not.toContain('cannot find value')
    expect(named).not.toContain('secret-output')
    expect(named).not.toContain('Unsaved editor buffers may be listed')
    expect(named).not.toContain('# +')
    expect(named.startsWith('Current verification evidence')).toBe(true)

    const noPaths = noticeOf(evidence('npx tsc -b', 2, {
      commandFresh: false,
      outputExcerpt: 'error TS2307 FILE BODY',
    }))
    expect(noPaths).toContain('the command "npx tsc -b" previously exited 2')
    expect(noPaths).toContain('does not prove the current files')
    expect(noPaths).toContain('This is not a test command and is not test evidence.')
    expect(noPaths).toContain('Unsaved editor buffers may be listed in the separate unsaved notice.')
    expect(noPaths).not.toContain('the command "npx tsc -b" exited 2')
    expect(noPaths).not.toContain('Incomplete output clip')
    expect(noPaths).not.toContain('FILE BODY')
    expect(noPaths).not.toContain('error TS2307')
    expect(noPaths).not.toContain('# +')

    const passedDirty = noticeOf(evidence('echo hi', 0, {
      commandFresh: false,
      outputExcerpt: 'FILE BODY',
    }))
    expect(passedDirty).toContain('the command "echo hi" previously exited 0')
    expect(passedDirty).toContain('does not prove the current files')
    expect(passedDirty).toContain('Unsaved editor buffers may be listed in the separate unsaved notice.')
    expect(passedDirty).not.toContain('the command "echo hi" exited 0')
    expect(passedDirty).not.toContain('Incomplete output clip')
    expect(passedDirty).not.toContain('FILE BODY')

    const rejected = noticeOf(evidence('cargo build', 1, {
      disposition: 'rejected',
      commandFresh: false,
      commandStalePaths: ['src/a.rs'],
      outputExcerpt: 'FILE BODY',
    }))
    expect(rejected).toContain('was rejected and did not complete')
    expect(rejected).not.toContain('previously exited')
    expect(rejected).not.toContain('src/a.rs')
    expect(rejected).not.toContain('Incomplete output clip')
    expect(rejected).not.toContain('FILE BODY')

    const aborted = noticeOf(evidence('cargo build', 1, {
      disposition: 'aborted',
      commandFresh: false,
      commandStalePaths: ['src/a.rs'],
      outputExcerpt: 'FILE BODY',
    }))
    expect(aborted).toContain('was aborted and did not complete')
    expect(aborted).not.toContain('previously exited')
    expect(aborted).not.toContain('src/a.rs')
    expect(aborted).not.toContain('Incomplete output clip')

    const later = noticeOf(evidence('cargo build', 1, {
      fresh: false,
      stalePaths: ['src/a.ts'],
      testCommand: 'npm test',
      testCode: 0,
      testAt: 1,
      commandAt: 8,
      commandFresh: false,
      commandStalePaths: ['src/main.rs', 'src/a.ts'],
      outputExcerpt: 'old test output FILE BODY',
      commandExcerpt: 'error[E0425]: missing FILE BODY',
    }))
    expect(later).toContain('the test command "npm test" previously exited 0')
    expect(later).toContain('src/a.ts')
    expect(later).toContain('The command "cargo build" previously exited 1')
    expect(later).toContain('does not prove the current files')
    expect(later).toContain('src/main.rs')
    expect(later.indexOf('the test command "npm test"')).toBeLessThan(later.indexOf('The command "cargo build"'))
    expect(later).not.toContain('The command "cargo build" exited 1')
    expect(later).not.toContain('Incomplete output clip')
    expect(later).not.toContain('FILE BODY')
    expect(later).not.toContain('error[E0425]')
    expect(later).not.toContain('old test output')

    const many = Array.from({ length: UNSAVED_PATH_LIMIT + 1 }, (_, index) => `c${String(index).padStart(2, '0')}.rs`)
    const hidden = many.length - UNSAVED_PATH_LIMIT
    const tail = Math.ceil(UNSAVED_PATH_LIMIT / 2)
    const head = UNSAVED_PATH_LIMIT - tail
    const cappedCommand = noticeOf(evidence('cargo build', 1, {
      commandFresh: false,
      commandStalePaths: [...many].reverse(),
      outputExcerpt: 'FILE BODY',
    }))
    expect(cappedCommand).toContain('previously exited 1')
    expect(cappedCommand).toContain('does not prove the current files')
    const lines = cappedCommand.split('\n')
    const start = lines.indexOf(many[0]!)
    expect(start).toBeGreaterThan(0)
    expect(lines.slice(start, start + head)).toEqual(many.slice(0, head))
    expect(lines[start + head]).toBe(`# +${hidden}`)
    expect(lines.slice(start + head + 1, start + head + 1 + tail)).toEqual(many.slice(many.length - tail))
    expect(cappedCommand).toContain('The # +N line counts paths left out of this list.')
    expect(cappedCommand).toContain('This is not a test command and is not test evidence.')
    for (const path of many.slice(head, many.length - tail)) expect(cappedCommand).not.toContain(path)
    expect(cappedCommand).not.toContain('FILE BODY')
    expect(cappedCommand).not.toContain('Incomplete output clip')
    expect(cappedCommand).not.toContain('Unsaved editor buffers may be listed')
  })

  it('redacts embedded data in a fresh failure clip and omits an empty excerpt', () => {
    const leak = 'LEAK data:image/png;base64,DDDD secret-output'
    const failed = noticeOf(evidence('npm test', 1, {
      fresh: true,
      outputExcerpt: `FAIL src/a.test.ts\n${leak}\nexpected 1\napi_key=supersecretvalue`,
    }))
    expect(failed).toContain('failed with exit 1')
    expect(failed).toContain('This is current evidence that this test command failed.')
    expect(failed).toContain('Incomplete output clip, not the full log (exit code is the only verdict):')
    expect(failed).toContain('FAIL src/a.test.ts LEAK [data] secret-output expected 1 [secret]')
    expect(failed).not.toContain(leak)
    expect(failed).not.toContain('data:image')
    expect(failed).not.toContain('base64')
    expect(failed).not.toContain('DDDD')
    expect(failed).not.toContain('supersecretvalue')
    expect(failed).not.toContain('passed with exit 0')
    const payload = fittedPayload([{ role: 'user', content: '现在' }], 'default', 32_768, evidence('npm test', 1, { fresh: true, outputExcerpt: leak }))
    expect(JSON.stringify(payload)).not.toContain(leak)
    expect(JSON.stringify(payload)).not.toContain('base64')
    expect(JSON.stringify(payload)).toContain('LEAK [data] secret-output')

    const onlyData = noticeOf(evidence('npm test', 1, { fresh: true, outputExcerpt: 'data:image/png;base64,ONLYPAYLOAD' }))
    expect(onlyData).toContain('Incomplete output clip, not the full log (exit code is the only verdict): [data]')
    expect(onlyData).not.toContain('ONLYPAYLOAD')
    expect(onlyData).not.toContain('base64')

    const keyed = noticeOf(evidence('npm test', 1, { fresh: true, outputExcerpt: 'boom sk-abcdefghijklmnop ok' }))
    expect(keyed).toContain('boom [secret] ok')
    expect(keyed).not.toContain('sk-abcdefghijklmnop')

    for (const outputExcerpt of ['', ' \n\t ']) {
      const quiet = noticeOf(evidence('npm test', 1, { fresh: true, outputExcerpt }))
      expect(quiet).toContain('the test command "npm test" failed with exit 1')
      expect(quiet).toContain('This is current evidence that this test command failed.')
      expect(quiet).not.toContain('Incomplete output clip')
      expect(quiet).not.toContain('only verdict')
    }

    const staleFail = noticeOf(evidence('npm test', 1, { fresh: false, outputExcerpt: `still failing\n${leak}` }))
    expect(staleFail).toContain('does not prove the current files')
    expect(staleFail).toContain('Unsaved editor buffers may be listed in the separate unsaved notice.')
    expect(staleFail).not.toContain('Incomplete output clip')
    expect(staleFail).not.toContain('not a test command')
    expect(staleFail).not.toContain('secret-output')
    expect(staleFail).not.toContain('base64')
    expect(staleFail).not.toContain(leak)

    const otherFail = noticeOf(evidence('echo hi', 1, { outputExcerpt: leak }))
    expect(otherFail).toContain('the command "echo hi" exited 1. This is not a test command and is not test evidence.')
    expect(otherFail).toContain('Incomplete output clip, not the full log (exit code is the only verdict): LEAK [data] secret-output')
    expect(otherFail).not.toContain('the test command "echo hi"')
    expect(otherFail).not.toContain('passed with exit 0')
    expect(otherFail).not.toContain(leak)
    expect(otherFail).not.toContain('data:')
    expect(otherFail).not.toContain('base64')
    expect(otherFail).not.toContain('AAAA')
    const otherPayload = fittedPayload([{ role: 'user', content: '现在' }], 'default', 32_768, evidence('echo hi', 1, { outputExcerpt: leak }))
    expect(JSON.stringify(otherPayload)).toContain('LEAK [data] secret-output')
    expect(JSON.stringify(otherPayload)).not.toContain(leak)
    expect(JSON.stringify(otherPayload)).not.toContain('base64')
    expect(JSON.stringify(otherPayload)).not.toContain('AAAA')

    for (const outputExcerpt of ['', ' \n\t ']) {
      const quietCommand = noticeOf(evidence('cargo build', 1, { outputExcerpt }))
      expect(quietCommand).toContain('the command "cargo build" exited 1. This is not a test command and is not test evidence.')
      expect(quietCommand).not.toContain('Incomplete output clip')
      expect(quietCommand).not.toContain('only verdict')
    }

    const keyedCommand = noticeOf(evidence('npx tsc -b', 2, { outputExcerpt: 'error TS2307 sk-abcdefghijklmnop data:image/png;base64,DDDD' }))
    expect(keyedCommand).toContain('the command "npx tsc -b" exited 2. This is not a test command and is not test evidence.')
    expect(keyedCommand).toContain('Incomplete output clip, not the full log (exit code is the only verdict): error TS2307 [secret] [data]')
    expect(keyedCommand).not.toContain('the test command "npx tsc -b"')
    expect(keyedCommand).not.toContain('sk-abcdefghijklmnop')
    expect(keyedCommand).not.toContain('base64')
    expect(keyedCommand).not.toContain('DDDD')
    expect(keyedCommand).not.toContain('data:')

    const saysPassed = noticeOf(evidence('npm test', 4, {
      fresh: true,
      outputExcerpt: '1 failed, 2 passed\nAssertionError: expected 1',
    }))
    expect(saysPassed).toContain('failed with exit 4')
    expect(saysPassed).toContain('This is current evidence that this test command failed.')
    expect(saysPassed).toContain('1 failed, 2 passed AssertionError: expected 1')
    expect(saysPassed).not.toContain('passed with exit 0')
    expect(saysPassed).not.toContain('current evidence that this test command passed')

    const head = 'HEAD-MARKER '
    const tail = ' TAIL-MARKER'
    const longUri = `data:application/octet-stream;base64,${'Q'.repeat(400)}`
    const longClip = noticeOf(evidence('npm test', 3, { fresh: true, outputExcerpt: `${head}${'y'.repeat(400)} ${longUri}${tail}` }))
    expect(longClip).toContain('failed with exit 3')
    expect(longClip).toContain('TAIL-MARKER')
    expect(longClip).toContain('[data]')
    expect(longClip).not.toContain('HEAD-MARKER')
    expect(longClip).not.toContain('base64')
    expect(longClip).not.toContain('Q'.repeat(40))
    const clip = longClip.slice(longClip.indexOf('Incomplete output clip'))
    expect(clip.length).toBeLessThanOrEqual('Incomplete output clip, not the full log (exit code is the only verdict): '.length + 180)

    const seenBefore = noticeOf(evidence('npm test', 1, {
      fresh: true,
      outputExcerpt: `seen-before data:image/png;base64,${'Z'.repeat(500)}`,
    }))
    expect(seenBefore).toContain('seen-before [data]')
    expect(seenBefore).not.toContain('Z'.repeat(20))
    expect(seenBefore).not.toContain('base64')

    const commandHead = 'CMD-HEAD '
    const commandTail = ' CMD-TAIL'
    const commandUri = `data:application/octet-stream;base64,${'Q'.repeat(400)}`
    const longCommand = noticeOf(evidence('cargo build', 1, { outputExcerpt: `${commandHead}${'y'.repeat(400)} ${commandUri}${commandTail}` }))
    expect(longCommand).toContain('the command "cargo build" exited 1')
    expect(longCommand).toContain('not a test command')
    expect(longCommand).toContain('CMD-TAIL')
    expect(longCommand).toContain('[data]')
    expect(longCommand).not.toContain('CMD-HEAD')
    expect(longCommand).not.toContain('base64')
    expect(longCommand).not.toContain('Q'.repeat(40))
    const commandClip = longCommand.slice(longCommand.indexOf('Incomplete output clip'))
    expect(commandClip.length).toBeLessThanOrEqual('Incomplete output clip, not the full log (exit code is the only verdict): '.length + 180)
  })

  it('keeps a mid-log error in a long failure clip and still tails when none is there', () => {
    const secretLine = 'AssertionError: expected 1 api_key=supersecretvalue data:image/png;base64,AAAA sk-abcdefghijklmnop'
    const log = noticeFailureLog(['src/a.test.ts:10', 'suite > adds', secretLine].join('\n'))
    expect(log.length).toBeGreaterThan(180)
    const failed = noticeOf(evidence('npm test', 1, { fresh: true, outputExcerpt: log }))
    expect(failed).toContain('failed with exit 1')
    expect(failed).toContain('This is current evidence that this test command failed.')
    expect(failed).toContain('src/a.test.ts:10')
    expect(failed).toContain('suite > adds')
    expect(failed).toContain('AssertionError: expected 1 [secret] [data] [secret]')
    expect(failed).not.toContain('ONLY-IN-THE-MIDDLE')
    expect(failed).not.toContain('supersecretvalue')
    expect(failed).not.toContain('sk-abcdefghijklmnop')
    expect(failed).not.toContain('base64')
    expect(failed).not.toContain('data:')
    expect(failed).not.toContain('AAAA')
    expect(failed).not.toContain('passed with exit 0')
    expect(failed.split('AssertionError: expected 1')).toHaveLength(2)
    const source = [{ role: 'user' as const, content: '现在' }]
    const snapshot = source.map((message) => ({ ...message }))
    const payload = fittedPayload(source, 'default', 32_768, evidence('npm test', 1, { fresh: true, outputExcerpt: log }))
    expect(source).toEqual(snapshot)
    expect(JSON.stringify(source)).not.toContain('Incomplete output clip')
    expect(JSON.stringify(source)).not.toContain('supersecretvalue')
    expect(JSON.stringify(payload)).toContain('AssertionError: expected 1 [secret] [data] [secret]')
    expect(JSON.stringify(payload)).not.toContain('supersecretvalue')
    expect(JSON.stringify(payload)).not.toContain('sk-abcdefghijklmnop')
    expect(JSON.stringify(payload)).not.toContain('base64')
    expect(JSON.stringify(payload)).not.toContain('data:')

    const buildLog = noticeFailureLog('src/main.rs:12\nerror[E0425]: cannot find value `missing` in this scope')
    const command = noticeOf(evidence('cargo build', 1, { outputExcerpt: buildLog }))
    expect(command).toContain('the command "cargo build" exited 1')
    expect(command).toContain('not a test command')
    expect(command).toContain('src/main.rs:12')
    expect(command).toContain('error[E0425]: cannot find value `missing` in this scope')
    expect(command).not.toContain('ONLY-IN-THE-MIDDLE')
    expect(command).not.toContain('the test command "cargo build"')
    expect(command.split('error[E0425]: cannot find value `missing` in this scope')).toHaveLength(2)

    const duplicated = `${noticeFailureLog('ERROR middle once')}\nERROR tail once`
    const once = noticeOf(evidence('npm test', 1, { fresh: true, outputExcerpt: duplicated }))
    expect(once.split('ERROR middle once')).toHaveLength(2)
    expect(once.split('ERROR tail once')).toHaveLength(2)

    const marked = `AssertionError: expected 1 api_key=supersecretvalue\n# +${'1'.repeat(60)}\n${'T'.repeat(140)}`
    const preserved = noticeOf(evidence('npm test', 1, { fresh: true, outputExcerpt: marked }))
    expect(preserved).toContain('AssertionError: expected 1 [secret]')
    expect(preserved).toContain(`# +${'1'.repeat(60)}`)
    expect(preserved).toContain('T'.repeat(20))
    expect(preserved).not.toContain('supersecretvalue')
    expect(preserved.split('AssertionError: expected 1')).toHaveLength(2)

    const plain = `HEAD-MARKER ${'y'.repeat(400)} TAIL-MARKER`
    const noMatch = noticeOf(evidence('echo hi', 1, { outputExcerpt: plain }))
    expect(noMatch).toContain('TAIL-MARKER')
    expect(noMatch).not.toContain('HEAD-MARKER')
    expect(noMatch).toContain('not a test command')
    const clip = noMatch.slice(noMatch.indexOf('Incomplete output clip'))
    expect(clip.length).toBeLessThanOrEqual('Incomplete output clip, not the full log (exit code is the only verdict): '.length + 180)

    const passed = noticeOf(evidence('npm test', 0, { fresh: true, outputExcerpt: log }))
    expect(passed).toContain('passed with exit 0')
    expect(passed).not.toContain('Incomplete output clip')
    expect(passed).not.toContain('AssertionError')
    expect(passed).not.toContain('supersecretvalue')
    expect(passed).not.toContain('base64')

    const stale = noticeOf(evidence('npm test', 1, { fresh: false, outputExcerpt: log }))
    expect(stale).toContain('does not prove the current files')
    expect(stale).toContain('Unsaved editor buffers may be listed in the separate unsaved notice.')
    expect(stale).not.toContain('Incomplete output clip')
    expect(stale).not.toContain('AssertionError')
    expect(stale).not.toContain('supersecretvalue')

    const rejected = noticeOf(evidence('npm test', 1, { disposition: 'rejected', outputExcerpt: log }))
    expect(rejected).toContain('was rejected and did not complete')
    expect(rejected).not.toContain('Incomplete output clip')
    expect(rejected).not.toContain('AssertionError')
    expect(rejected).not.toContain('supersecretvalue')

    const aborted = noticeOf(evidence('cargo test', 1, { disposition: 'aborted', outputExcerpt: log }))
    expect(aborted).toContain('was aborted and did not complete')
    expect(aborted).not.toContain('Incomplete output clip')
    expect(aborted).not.toContain('AssertionError')
    expect(aborted).not.toContain('supersecretvalue')
  })

  it('mentions a later failed command beside an earlier test, and still reserves its room', () => {
    const buildLeak = `error[E0425]\n${LEAK}\napi_key=supersecretvalue`
    const beside = noticeOf(evidence('cargo build', 1, {
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 2,
      commandAt: 9,
      outputExcerpt: 'test stayed quiet',
      commandExcerpt: buildLeak,
    }))
    expect(beside).toContain('the test command "npm test" passed with exit 0')
    expect(beside).toContain('This is current evidence that this test command passed.')
    expect(beside).toContain('The command "cargo build" exited 1. This is not a test command and is not test evidence.')
    expect(beside).toContain('Incomplete output clip, not the full log (exit code is the only verdict): error[E0425] LEAK [data] secret-output [secret]')
    expect(beside.indexOf('the test command "npm test"')).toBeLessThan(beside.indexOf('The command "cargo build"'))
    expect(beside).not.toContain('the test command "cargo build"')
    expect(beside).not.toContain('test stayed quiet')
    expect(beside).not.toContain(LEAK)
    expect(beside).not.toContain('base64')
    expect(beside).not.toContain('AAAA')
    expect(beside).not.toContain('supersecretvalue')
    const besidePayload = fittedPayload([{ role: 'user', content: '现在' }], 'default', 32_768, evidence('cargo build', 1, {
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 2,
      commandAt: 9,
      commandExcerpt: buildLeak,
    }))
    expect(JSON.stringify(besidePayload)).not.toContain(LEAK)
    expect(JSON.stringify(besidePayload)).not.toContain('base64')
    expect(JSON.stringify(besidePayload)).not.toContain('supersecretvalue')
    expect(JSON.stringify(besidePayload)).toContain('LEAK [data] secret-output [secret]')

    const bothFail = noticeOf(evidence('npx tsc -b', 1, {
      fresh: true,
      testCommand: 'npm test',
      testCode: 2,
      testAt: 1,
      commandAt: 6,
      outputExcerpt: 'FAIL src/a.test.ts expected 1',
      commandExcerpt: `error TS2307\n${LEAK}`,
    }))
    expect(bothFail).toContain('the test command "npm test" failed with exit 2')
    expect(bothFail).toContain('This is current evidence that this test command failed.')
    expect(bothFail).toContain('Incomplete output clip, not the full log (exit code is the only verdict): FAIL src/a.test.ts expected 1')
    expect(bothFail).toContain('The command "npx tsc -b" exited 1. This is not a test command and is not test evidence.')
    expect(bothFail).toContain('error TS2307 LEAK [data] secret-output')
    expect(bothFail.match(/Incomplete output clip/g)).toHaveLength(2)
    expect(bothFail.indexOf('FAIL src/a.test.ts')).toBeLessThan(bothFail.indexOf('The command "npx tsc -b"'))
    expect(bothFail).not.toContain('the test command "npx tsc -b"')
    expect(bothFail).not.toContain(LEAK)
    expect(bothFail).not.toContain('base64')

    const staleAndBuild = noticeOf(evidence('cargo build', 1, {
      fresh: false,
      stalePaths: ['src/b.ts', 'src/a.ts'],
      testCommand: 'py -m pytest',
      testCode: 0,
      testAt: 1,
      commandAt: 7,
      outputExcerpt: 'old passed output',
      commandExcerpt: 'error: could not compile',
    }))
    expect(staleAndBuild).toContain('the test command "py -m pytest" previously exited 0')
    expect(staleAndBuild).toContain('does not prove the current files')
    expect(staleAndBuild).toContain('src/a.ts\nsrc/b.ts')
    expect(staleAndBuild.indexOf('src/a.ts')).toBeLessThan(staleAndBuild.indexOf('The command "cargo build"'))
    expect(staleAndBuild).toContain('The command "cargo build" exited 1. This is not a test command and is not test evidence.')
    expect(staleAndBuild).toContain('Incomplete output clip, not the full log (exit code is the only verdict): error: could not compile')
    expect(staleAndBuild).not.toContain('current evidence that this test command passed')
    expect(staleAndBuild).not.toContain('old passed output')
    expect(staleAndBuild).not.toContain('Unsaved editor buffers may be listed')

    const laterOk = noticeOf(evidence('echo hi', 0, {
      fresh: true,
      testCommand: 'npx vitest run',
      testCode: 2,
      testAt: 2,
      commandAt: 9,
      outputExcerpt: 'FAIL assertion',
      commandExcerpt: LEAK,
    }))
    expect(laterOk).toContain('the test command "npx vitest run" failed with exit 2')
    expect(laterOk).toContain('Incomplete output clip, not the full log (exit code is the only verdict): FAIL assertion')
    expect(laterOk).not.toContain('echo hi')
    expect(laterOk).not.toContain('not a test command')
    expect(laterOk).not.toContain('LEAK')
    expect(laterOk).not.toContain('base64')

    const laterRejected = noticeOf(evidence('echo later', 1, {
      disposition: 'rejected',
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 2,
      commandAt: 9,
      commandExcerpt: LEAK,
    }))
    expect(laterRejected).toContain('the test command "npm test" passed with exit 0')
    expect(laterRejected).not.toContain('echo later')
    expect(laterRejected).not.toContain('rejected')
    expect(laterRejected).not.toContain('Incomplete output clip')
    expect(laterRejected).not.toContain('LEAK')

    const laterAbort = noticeOf(evidence('cargo build', 1, {
      disposition: 'aborted',
      fresh: false,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 2,
      commandAt: 9,
      commandExcerpt: LEAK,
    }))
    expect(laterAbort).toContain('previously exited 0')
    expect(laterAbort).toContain('does not prove the current files')
    expect(laterAbort).toContain('Unsaved editor buffers may be listed in the separate unsaved notice.')
    expect(laterAbort).not.toContain('cargo build')
    expect(laterAbort).not.toContain('aborted')
    expect(laterAbort).not.toContain('Incomplete output clip')

    const emptyLater = noticeOf(evidence('cargo build', 1, {
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 1,
      commandAt: 4,
      outputExcerpt: 'unused test output',
      commandExcerpt: '  \n',
    }))
    expect(emptyLater).toContain('the test command "npm test" passed with exit 0')
    expect(emptyLater).toContain('The command "cargo build" exited 1. This is not a test command and is not test evidence.')
    expect(emptyLater).not.toContain('Incomplete output clip')
    expect(emptyLater).not.toContain('unused test output')

    const laterTest = noticeOf(evidence('cargo test', 1, {
      fresh: true,
      testCommand: 'npm test',
      testCode: 0,
      testAt: 3,
      commandAt: 8,
      commandExcerpt: 'failed tests should stay off this sentence',
    }))
    expect(laterTest).toContain('the test command "npm test" passed with exit 0')
    expect(laterTest).not.toContain('cargo test')
    expect(laterTest).not.toContain('not a test command')
    expect(laterTest).not.toContain('failed tests should stay off this sentence')

    const contextWindow = 32_768
    const budget = promptBudget(contextWindow)
    const verification = evidence('echo hi', 1, { outputExcerpt: LEAK })
    const probe = fittedPayload([], 'default', contextWindow, verification)
    const evidenceMessage = probe[1]
    expect(evidenceMessage?.role).toBe('system')
    expect(String(evidenceMessage?.content)).toContain('Incomplete output clip')
    const evidenceCost = estimateMessages([evidenceMessage ?? { role: 'system', content: '' }])
    const quiet = evidence('echo hi', 1, { outputExcerpt: '' })
    const quietCost = estimateMessages([fittedPayload([], 'default', contextWindow, quiet)[1] ?? { role: 'system', content: '' }])
    expect(evidenceCost).toBeGreaterThan(quietCost)
    const systemCost = estimateMessages([{ role: 'system', content: systemPrompt() }])
    const roundsCost = estimateMessages([{ role: 'system', content: toolRoundNotice() }])
    const newest: OaiMessage = { role: 'user', content: '现在' }
    const oldCost = budget - systemCost - roundsCost - estimateMessages([newest])
    expect(oldCost).toBeGreaterThan(evidenceCost)
    const old = userCosting(oldCost)
    const bare = fittedPayload([old, newest], 'default', contextWindow)
    expect(bare.some((message) => message.content === old.content)).toBe(true)
    const payload = fittedPayload([old, newest], 'default', contextWindow, verification)
    expect(String(payload[2]?.content)).toContain('the command "echo hi" exited 1')
    expect(String(payload[2]?.content)).toContain('LEAK [data] secret-output')
    expect(payload.at(-1)).toEqual(newest)
    expect(payload.some((message) => message.content === old.content)).toBe(false)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(budget)
    expect(JSON.stringify(payload)).not.toContain(LEAK)

    const source = [{ role: 'user' as const, content: '现在' }]
    const snapshot = source.map((message) => ({ ...message }))
    const preview = buildRequestPreview({
      transcript: source,
      user: '接着看',
      model: 'test',
      contextWindow,
      verification,
    })
    expect(preview.kept.some((line) => line.label === '验证证据')).toBe(true)
    expect(preview.estimatedTokens).toBe(estimateMessages(fittedPayload(
      pendingTranscript(source, '接着看', [], 'test'),
      'default',
      contextWindow,
      verification,
    )))
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(source).toEqual(snapshot)
    expect(JSON.stringify(source)).not.toContain('Current verification evidence')
    expect(JSON.stringify(source)).not.toContain('Incomplete output clip')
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
    expect(String(payload[2]?.content)).toBe(toolRoundNotice())
    expect(payload[3]?.content).toBe('现在')
    expect(payload.slice(3).every((message) => message.role !== 'system')).toBe(true)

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
    expect(preview.kept.map((line) => line.label)).toEqual(['系统提示', '验证证据', '轮次', '先看测试', '现在修 duration'])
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
    const roundsCost = estimateMessages([{ role: 'system', content: toolRoundNotice() }])
    const newest: OaiMessage = { role: 'user', content: '现在' }
    const oldCost = budget - systemCost - roundsCost - estimateMessages([newest])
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
    expect(String(payload[2]?.content)).toContain('Incomplete output clip, not the full log')
    expect(String(payload[2]?.content)).toContain('LEAK [data] secret-output')
    expect(String(payload[2]?.content)).not.toContain('base64')
    expect(String(payload[2]?.content)).not.toContain(LEAK)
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

  it('shortens older tool results so earlier turns can stay', () => {
    const oldText = toolText(8_000)
    const newestText = overKeep('NEW')
    const shortText = 'd src'
    const barely = 'b'.repeat(TOOL_RESULT_KEEP_CHARS + 1)
    const early: OaiMessage = { role: 'user', content: `keep-early ${'U'.repeat(2_000)}` }
    const ack: OaiMessage = { role: 'assistant', content: `ack-early ${'A'.repeat(2_000)}` }
    const second: OaiMessage = { role: 'user', content: 'keep-second-instruction' }
    const oldCall = toolCall('old', 'cat old.log')
    const shortCall = toolCall('short', 'ls')
    const barelyCall = toolCall('barely', 'pwd')
    const newCall = toolCall('new', 'cat new.log')
    const oldTool = toolResult('old', oldText)
    const shortTool = toolResult('short', shortText)
    const barelyTool = toolResult('barely', barely)
    const newTool = toolResult('new', newestText)
    const now: OaiMessage = { role: 'user', content: 'now' }
    const transcript = [early, ack, oldCall, oldTool, shortCall, shortTool, barelyCall, barelyTool, second, newCall, newTool, now]
    const snapshot = structuredClone(transcript)
    const excerpt = expectedExcerpt(oldText)
    const shrunk = transcript.map((message) => message === oldTool ? toolResult('old', excerpt) : message)
    const shrunkCost = estimateMessages([{ role: 'system', content: systemPrompt() }, { role: 'system', content: TRUNCATION_NOTICE }, { role: 'system', content: toolRoundNotice() }, ...shrunk])
    const fullCost = estimateMessages([{ role: 'system', content: systemPrompt() }, ...transcript])
    const contextWindow = contextWindowCovering(shrunkCost)
    expect(promptBudget(contextWindow)).toBeGreaterThanOrEqual(shrunkCost)
    expect(promptBudget(contextWindow)).toBeLessThan(fullCost)

    const payload = fittedPayload(transcript, 'default', contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(oldTool.content).toBe(oldText)
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(payload[1]).toMatchObject({ role: 'system', content: TRUNCATION_NOTICE })
    expect(String(payload[2]?.content)).toBe(toolRoundNotice())
    expect(payload.slice(3).every((message) => message.role !== 'system')).toBe(true)
    expect(payload.some((message) => String(message.content).includes('Earlier conversation was omitted'))).toBe(false)
    const headChars = Math.ceil(TOOL_RESULT_KEEP_CHARS / 2)
    const tailChars = TOOL_RESULT_KEEP_CHARS - headChars
    expect(payload.find((message) => message.tool_call_id === 'old')?.content).toBe(
      `${'H'.repeat(headChars)}\n# +8000\n${'T'.repeat(tailChars)}`,
    )
    expect(payload.find((message) => message.tool_call_id === 'short')).toBe(shortTool)
    expect(payload.find((message) => message.tool_call_id === 'barely')).toBe(barelyTool)
    expect(payload.find((message) => message.tool_call_id === 'new')).toBe(newTool)
    expect(newTool.content).toBe(newestText)
    expect(newestText.length).toBeGreaterThan(TOOL_RESULT_KEEP_CHARS)
    expect(payload).toContain(early)
    expect(payload).toContain(ack)
    expect(payload).toContain(second)
    expect(payload.at(-1)).toBe(now)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(contextWindow))

    const preview = buildRequestPreview({
      transcript: transcript.slice(0, -1),
      user: 'now',
      model: 'test',
      contextWindow,
    })
    expect(preview.droppedMessages).toBe(0)
    expect(preview.droppedTurns).toBe(0)
    expect(preview.shortenedToolResults).toBe(1)
    expect(preview.estimatedTokens).toBe(estimateMessages(fittedPayload(transcript, 'default', contextWindow)))
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(preview.kept[1]).toMatchObject({ role: 'system', label: '工具节选' })
    expect(previewSummary(preview)).toContain('没有略过')
    expect(previewSummary(preview)).toContain('缩短了 1 条更早的工具结果')
    expect(previewSummary(preview)).not.toContain('缩短了 0')
  })

  it('keeps a mid-log failure line when an older tool result is shortened', () => {
    const failedText = failedToolLog()
    const quietText = `\r${toolText(8_000)}`
    const shortText = 'ERROR: fits'
    const newestText = overKeep('NEW')
    const failedExcerpt = clipFailedWithin(failedText, TOOL_RESULT_KEEP_CHARS)
    const quietExcerpt = expectedExcerpt(quietText)
    expect(failedText.length).toBeGreaterThan(TOOL_RESULT_KEEP_CHARS)
    expect(quietText.length).toBeGreaterThan(TOOL_RESULT_KEEP_CHARS)
    expect(shortText.length).toBeLessThanOrEqual(TOOL_RESULT_KEEP_CHARS)
    expect(newestText.length).toBeGreaterThan(TOOL_RESULT_KEEP_CHARS)
    if (failedExcerpt == null) throw new Error('clipFailedWithin returned null')
    expect(failedExcerpt).toContain('src/app.test.ts:12:1\nsuite > adds\nAssertionError: expected true to be false')
    expect(failedExcerpt).toContain('before later one\nbefore later two\nERROR: later boom')
    expect(failedExcerpt.indexOf('AssertionError: expected true to be false')).toBeLessThan(failedExcerpt.indexOf('ERROR: later boom'))
    expect(failedExcerpt).toContain('ONLY-AT-START')
    expect(failedExcerpt).toContain('ONLY-AT-END')
    expect(failedExcerpt).not.toContain('ONLY-IN-THE-MIDDLE')
    expect(failedExcerpt).not.toContain('\r')
    expect(failedExcerpt.length).toBeLessThan(failedText.length)
    expectOmissionAccounting(failedExcerpt, failedText)
    expect(expectedExcerpt(failedText)).not.toContain('AssertionError: expected true to be false')
    expect(expectedExcerpt(failedText)).not.toContain('ERROR: later boom')
    expect(quietExcerpt).toContain('\r')
    expect(quietExcerpt.startsWith('\r')).toBe(true)

    const early: OaiMessage = { role: 'user', content: `keep-early ${'U'.repeat(2_000)}` }
    const failedCall = toolCall('failed', 'cat failed.log')
    const quietCall = toolCall('quiet', 'cat quiet.log')
    const shortCall = toolCall('short', 'pwd')
    const newCall = toolCall('new', 'cat new.log')
    const failedTool = toolResult('failed', failedText)
    const quietTool = toolResult('quiet', quietText)
    const shortTool = toolResult('short', shortText)
    const newTool = toolResult('new', newestText)
    const now: OaiMessage = { role: 'user', content: 'now' }
    const transcript = [early, failedCall, failedTool, quietCall, quietTool, shortCall, shortTool, newCall, newTool, now]
    const snapshot = structuredClone(transcript)
    const shrunk = [
      early,
      failedCall,
      toolResult('failed', failedExcerpt),
      quietCall,
      toolResult('quiet', quietExcerpt),
      shortCall,
      shortTool,
      newCall,
      newTool,
      now,
    ]
    const shrunkCost = estimateMessages([
      { role: 'system', content: systemPrompt() },
      { role: 'system', content: TRUNCATION_NOTICE },
      { role: 'system', content: toolRoundNotice() },
      ...shrunk,
    ])
    const fullCost = estimateMessages([{ role: 'system', content: systemPrompt() }, ...transcript])
    const contextWindow = contextWindowCovering(shrunkCost)
    expect(promptBudget(contextWindow)).toBeGreaterThanOrEqual(shrunkCost)
    expect(promptBudget(contextWindow)).toBeLessThan(fullCost)

    const payload = fittedPayload(transcript, 'default', contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(failedTool.content).toBe(failedText)
    expect(quietTool.content).toBe(quietText)
    expect(shortTool.content).toBe(shortText)
    expect(newTool.content).toBe(newestText)
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(payload[1]).toMatchObject({ role: 'system', content: TRUNCATION_NOTICE })
    expect(String(payload[2]?.content)).toBe(toolRoundNotice())
    expect(payload.some((message) => String(message.content).includes('Earlier conversation was omitted'))).toBe(false)
    expect(payload.find((message) => message.tool_call_id === 'failed')?.content).toBe(failedExcerpt)
    expect(payload.find((message) => message.tool_call_id === 'quiet')?.content).toBe(quietExcerpt)
    expect(payload.find((message) => message.tool_call_id === 'short')).toBe(shortTool)
    expect(payload.find((message) => message.tool_call_id === 'new')).toBe(newTool)
    expect(payload).toContain(early)
    expect(payload.at(-1)).toBe(now)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(contextWindow))
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(JSON.stringify(transcript)).not.toContain('Older tool results were truncated')

    const preview = buildRequestPreview({
      transcript: transcript.slice(0, -1),
      user: 'now',
      model: 'test',
      contextWindow,
    })
    expect(preview.droppedMessages).toBe(0)
    expect(preview.droppedTurns).toBe(0)
    expect(preview.shortenedToolResults).toBe(2)
    expect(preview.kept[1]).toMatchObject({ role: 'system', label: '工具节选' })
    expect(previewSummary(preview)).toContain('缩短了 2 条更早的工具结果')
    expect(previewSummary(preview)).toContain('没有略过')
  })

  it('counts the sent omission after shortening, and still names the truncated results', () => {
    const contextWindow = 32_768
    const budget = promptBudget(contextWindow)
    const oldText = toolText(120_000)
    const excerpt = expectedExcerpt(oldText)
    const newestText = overKeep('NEW')
    const oldCall = toolCall('old', 'cat old.log')
    const newCall = toolCall('new', 'cat new.log')
    const oldTool = toolResult('old', oldText)
    const newTool = toolResult('new', newestText)
    const newest: OaiMessage = { role: 'user', content: '现在' }
    const baseMessages = [oldCall, toolResult('old', excerpt), newCall, newTool, newest]
    const baseCost = estimateMessages([{ role: 'system', content: systemPrompt() }, ...baseMessages])
    const noticeCost = estimateMessages([{ role: 'system', content: TRUNCATION_NOTICE }])
    const probe = fittedPayload(
      [{ role: 'user', content: '旧'.repeat(40_000) }, { role: 'user', content: '现在' }],
      'default',
      contextWindow,
    )
    const omissionCost = estimateMessages([probe[1] ?? { role: 'system', content: '' }])
    const fillerCost = budget - baseCost - noticeCost + 1
    expect(fillerCost).toBeGreaterThan(omissionCost)
    expect(baseCost + noticeCost + omissionCost).toBeLessThanOrEqual(budget)
    const filler = userCosting(fillerCost)
    expect(estimateMessages([filler])).toBe(fillerCost)
    const transcript = [filler, oldCall, oldTool, newCall, newTool, newest]
    const before = structuredClone(transcript)
    const unshrunk = fitMessages([{ role: 'system', content: systemPrompt() }, ...transcript], budget)
    expect(unshrunk.some((message) => message.content === oldText)).toBe(false)
    expect(unshrunk.some((message) => message.content === filler.content)).toBe(false)
    const unshrunkKept = unshrunk.filter((message) => message.role !== 'system').length
    expect(transcript.length - unshrunkKept).toBeGreaterThan(1)

    const payload = fittedPayload(transcript, 'default', contextWindow)
    expect(transcript).toEqual(before)
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(String(payload[1]?.content)).toContain('Earlier conversation was omitted to fit the context window')
    expect(payload[2]).toMatchObject({ role: 'system', content: TRUNCATION_NOTICE })
    expect(String(payload[3]?.content)).toBe(toolRoundNotice())
    expect(payload.slice(4).every((message) => message.role !== 'system')).toBe(true)
    expect(payload.some((message) => message.content === filler.content)).toBe(false)
    expect(String(payload[1]?.content)).toContain(`user: ${'a'.repeat(OMISSION_TASK_CHARS)}…`)
    expect(String(payload[1]?.content)).not.toContain('a'.repeat(OMISSION_TASK_CHARS + 1))
    expect(String(payload[1]?.content)).not.toContain(filler.content)
    expect(payload.find((message) => message.tool_call_id === 'old')?.content).toBe(excerpt)
    expect(String(excerpt)).toContain('# +120000')
    expect(payload.find((message) => message.tool_call_id === 'new')?.content).toBe(newestText)
    expect(payload.at(-1)).toEqual(newest)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(budget)

    const preview = buildRequestPreview({
      transcript: transcript.slice(0, -1),
      user: '现在',
      model: 'test',
      contextWindow,
    })
    expect(preview.droppedMessages).toBe(1)
    expect(preview.droppedTurns).toBe(1)
    expect(preview.shortenedToolResults).toBe(1)
    expect(String(payload[1]?.content)).toContain(`${preview.droppedTurns} turn`)
    expect(String(payload[1]?.content)).toContain(`${preview.droppedMessages} message`)
    expect(preview.kept[1]).toMatchObject({ role: 'system', label: '上下文说明' })
    expect(preview.kept[2]).toMatchObject({ role: 'system', label: '工具节选' })
    expect(preview.estimatedTokens).toBe(estimateMessages(payload))
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(previewSummary(preview)).toContain('略过 1 条更早的消息')
    expect(previewSummary(preview)).toContain('缩短了 1 条更早的工具结果')
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(JSON.stringify(transcript)).not.toContain('truncated')
  })

  it('leaves tool results whole when the transcript already fits', () => {
    const oldText = toolText(8_000)
    const newestText = overKeep('NEW')
    const oldTool = toolResult('old', oldText)
    const newTool = toolResult('new', newestText)
    const transcript: OaiMessage[] = [
      { role: 'user', content: 'keep-early-instruction' },
      toolCall('old', 'cat old.log'),
      oldTool,
      toolCall('new', 'cat new.log'),
      newTool,
      { role: 'user', content: 'now' },
    ]
    const snapshot = structuredClone(transcript)
    const payload = fittedPayload(transcript, 'default', 1_000_000)
    expect(transcript).toEqual(snapshot)
    expect(payload.find((message) => message.tool_call_id === 'old')).toBe(oldTool)
    expect(payload.find((message) => message.tool_call_id === 'new')).toBe(newTool)
    expect(payload.filter((message) => message.role === 'system')).toHaveLength(2)
    expect(String(payload[1]?.content)).toBe(toolRoundNotice())
    expect(JSON.stringify(payload)).not.toContain('truncated')
    expect(JSON.stringify(payload)).not.toContain('omitted')
    const preview = buildRequestPreview({
      transcript: transcript.slice(0, -1),
      user: 'now',
      model: 'test',
      contextWindow: 1_000_000,
    })
    expect(preview.droppedMessages).toBe(0)
    expect(preview.droppedTurns).toBe(0)
    expect(preview.shortenedToolResults).toBe(0)
    expect(previewSummary(preview)).toContain('没有略过')
    expect(previewSummary(preview)).not.toContain('缩短')

    const verified = fittedPayload(transcript, 'default', 1_000_000, evidence('npm test', 0, { fresh: true }))
    expect(verified.find((message) => message.tool_call_id === 'old')).toBe(oldTool)
    expect(String(verified[1]?.content)).toContain('Current verification evidence')
    expect(String(verified[1]?.content)).toContain('passed with exit 0')
    expect(verified.some((message) => String(message.content).startsWith('Older tool results'))).toBe(false)
    expect(transcript).toEqual(snapshot)
  })

  it('does not shorten the tool results a mid-turn resume just produced', () => {
    const oldText = toolText(8_000)
    const newestText = overKeep('NEW')
    const early: OaiMessage = { role: 'user', content: 'keep-early-instruction' }
    const oldCall = toolCall('old', 'cat old.log')
    const oldTool = toolResult('old', oldText)
    const newCall = toolCall('new', 'cat new.log')
    const newTool = toolResult('new', newestText)
    const transcript = [early, oldCall, oldTool, newCall, newTool]
    const snapshot = structuredClone(transcript)
    const excerpt = expectedExcerpt(oldText)
    const shrunkCost = estimateMessages([
      { role: 'system', content: systemPrompt() },
      { role: 'system', content: TRUNCATION_NOTICE },
      { role: 'system', content: toolRoundNotice() },
      early,
      oldCall,
      toolResult('old', excerpt),
      newCall,
      newTool,
    ])
    const fullCost = estimateMessages([{ role: 'system', content: systemPrompt() }, ...transcript])
    const contextWindow = contextWindowCovering(shrunkCost)
    expect(promptBudget(contextWindow)).toBeLessThan(fullCost)
    const payload = fittedPayload(transcript, 'default', contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(payload.at(-1)).toBe(newTool)
    expect(payload.at(-2)).toBe(newCall)
    expect(newTool.content).toBe(newestText)
    expect(payload.find((message) => message.tool_call_id === 'old')?.content).toBe(excerpt)
    expect(payload[1]).toMatchObject({ role: 'system', content: TRUNCATION_NOTICE })
    expect(payload.some((message) => String(message.content).includes('Earlier conversation was omitted'))).toBe(false)
    expect(payload).toContain(early)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(contextWindow))
    expect(transcript.at(-1)).toBe(newTool)
    expect(transcript.some((message) => message.role === 'user' && message !== early)).toBe(false)
  })

  it('keeps verification evidence and image groups while older tool text is shortened', () => {
    const picture = `data:image/png;base64,${'C'.repeat(2000)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const textPart = { type: 'text' as const, text: toolText(8_000) }
    const image: OaiMessage = {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: picture } },
      ],
    }
    const oldText = textPart.text
    const oldCall = toolCall('old', 'cat shot.log')
    const oldTool = toolResult('old', [textPart, imagePart])
    const newCall = toolCall('new', 'pwd')
    const newTool = toolResult('new', 'fresh-result')
    const now: OaiMessage = { role: 'user', content: 'now' }
    const early: OaiMessage = { role: 'user', content: 'keep-early-instruction' }
    const transcript: OaiMessage[] = [early, oldCall, oldTool, image, newCall, newTool, now]
    const verification = evidence('npm test', 1, { fresh: true })
    const verificationText = noticeOf(verification)
    const excerpt = expectedExcerpt(oldText)
    const shrunkTool = toolResult('old', [{ type: 'text' as const, text: excerpt }, imagePart])
    const shrunkTranscript = transcript.map((message) => message === oldTool ? shrunkTool : message)
    const verificationCost = estimateMessages([{ role: 'system', content: verificationText }])
    const shrunkCost = estimateMessages([
      { role: 'system', content: systemPrompt() },
      { role: 'system', content: TRUNCATION_NOTICE },
      { role: 'system', content: toolRoundNotice() },
      ...shrunkTranscript,
    ]) + verificationCost
    const fullCost = estimateMessages([{ role: 'system', content: systemPrompt() }, ...transcript])
    const contextWindow = contextWindowCovering(shrunkCost)
    expect(promptBudget(contextWindow) - verificationCost).toBeLessThan(fullCost)
    expect(promptBudget(contextWindow)).toBeGreaterThanOrEqual(shrunkCost)

    const payload = fittedPayload(transcript, 'default', contextWindow, verification)
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(payload[1]).toMatchObject({ role: 'system', content: TRUNCATION_NOTICE })
    expect(String(payload[2]?.content)).toBe(verificationText)
    expect(String(payload[3]?.content)).toBe(toolRoundNotice())
    expect(payload.slice(4).every((message) => message.role !== 'system')).toBe(true)
    expect(payload).toContain(image)
    expect(payload).toContain(early)
    const sent = payload.find((message) => message.tool_call_id === 'old')
    expect(sent?.content).toEqual([{ type: 'text', text: excerpt }, imagePart])
    expect(Array.isArray(sent?.content) ? sent.content[1] : null).toBe(imagePart)
    expect(textPart.text).toBe(oldText)
    expect(oldTool.content).toEqual([textPart, imagePart])
    expect(payload.find((message) => message.tool_call_id === 'new')).toBe(newTool)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(contextWindow))
    expect(JSON.stringify(payload)).toContain(picture)
    expect(String(payload[2]?.content)).toContain('Incomplete output clip, not the full log')
    expect(String(payload[2]?.content)).toContain('LEAK [data] secret-output')
    expect(String(payload[2]?.content)).not.toContain('base64')
    expect(String(payload[2]?.content)).not.toContain(LEAK)

    const preview = buildRequestPreview({
      transcript: transcript.slice(0, -1),
      user: 'now',
      model: 'deepseek/deepseek-v4.1-flash',
      contextWindow,
      verification,
    })
    expect(preview.droppedMessages).toBe(0)
    expect(preview.shortenedToolResults).toBe(1)
    expect(preview.kept.map((line) => line.label).slice(0, 3)).toEqual(['系统提示', '工具节选', '验证证据'])
    expect(preview.kept.some((line) => line.label.includes('图片'))).toBe(true)
    expect(preview.estimatedTokens).toBe(estimateMessages(payload))
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(previewSummary(preview)).toContain('缩短了 1 条更早的工具结果')
    expect(previewSummary(preview)).toContain('没有略过')
    expect(JSON.stringify(preview)).not.toContain('base64')
  })

  it('fits omission, truncation, and verification notices in the budget that is sent', () => {
    const oldText = toolText(8_000)
    const excerpt = expectedExcerpt(oldText)
    const huge: OaiMessage = { role: 'user', content: 'U'.repeat(80_000) }
    const oldCall = toolCall('old', 'cat old.log')
    const oldTool = toolResult('old', oldText)
    const newCall = toolCall('new', 'pwd')
    const newTool = toolResult('new', 'fresh-result')
    const now: OaiMessage = { role: 'user', content: '现在' }
    const transcript = [huge, oldCall, oldTool, newCall, newTool, now]
    const verification = evidence('npm test', 0, { fresh: false })
    const verificationText = noticeOf(verification)
    const probe = fittedPayload(
      [{ role: 'user', content: '旧'.repeat(40_000) }, { role: 'user', content: '现在' }],
      'default',
      32_768,
    )
    const omission = probe[1] ?? { role: 'system' as const, content: '' }
    const kept = [oldCall, toolResult('old', excerpt), newCall, newTool, now]
    const shrunkCost = estimateMessages([
      { role: 'system', content: systemPrompt() },
      omission,
      { role: 'system', content: TRUNCATION_NOTICE },
      { role: 'system', content: verificationText },
      { role: 'system', content: toolRoundNotice() },
      ...kept,
    ])
    const fullCost = estimateMessages([{ role: 'system', content: systemPrompt() }, ...transcript])
    const contextWindow = contextWindowCovering(shrunkCost)
    expect(promptBudget(contextWindow)).toBeLessThan(fullCost)

    const payload = fittedPayload(transcript, 'default', contextWindow, verification)
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(String(payload[1]?.content)).toContain('Earlier conversation was omitted to fit the context window')
    expect(String(payload[1]?.content)).toContain(`user: ${'U'.repeat(OMISSION_TASK_CHARS)}…`)
    expect(String(payload[1]?.content)).not.toContain('U'.repeat(OMISSION_TASK_CHARS + 1))
    expect(String(payload[1]?.content)).not.toContain('old.log')
    expect(estimateMessages([payload[1] ?? { role: 'system', content: '' }])).toBeLessThanOrEqual(estimateMessages([omission]))
    expect(payload[2]).toMatchObject({ role: 'system', content: TRUNCATION_NOTICE })
    expect(String(payload[3]?.content)).toBe(verificationText)
    expect(String(payload[4]?.content)).toBe(toolRoundNotice())
    expect(payload.slice(5).every((message) => message.role !== 'system')).toBe(true)
    expect(payload.some((message) => message.content === huge.content)).toBe(false)
    expect(payload.find((message) => message.tool_call_id === 'old')?.content).toBe(excerpt)
    expect(payload.find((message) => message.tool_call_id === 'new')).toBe(newTool)
    expect(payload.at(-1)?.content).toBe('现在')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(contextWindow))
    expect(huge.content).toBe('U'.repeat(80_000))

    const preview = buildRequestPreview({
      transcript: transcript.slice(0, -1),
      user: '现在',
      model: 'test',
      contextWindow,
      verification,
    })
    expect(preview.droppedMessages).toBe(1)
    expect(preview.droppedTurns).toBe(1)
    expect(preview.shortenedToolResults).toBe(1)
    expect(String(payload[1]?.content)).toContain('1 turn')
    expect(String(payload[1]?.content)).toContain('1 message')
    expect(preview.kept.slice(0, 5).map((line) => line.label)).toEqual(['系统提示', '上下文说明', '工具节选', '验证证据', '轮次'])
    expect(preview.estimatedTokens).toBe(estimateMessages(payload))
    expect(previewSummary(preview)).toContain('略过 1 条更早的消息')
    expect(previewSummary(preview)).toContain('缩短了 1 条更早的工具结果')
  })

  it('shortens a huge latest tool result on the overflow fit and leaves the ordinary fit whole', () => {
    const oldText = toolText(8_000)
    const quietText = `${'A'.repeat(4_000)}${'q'.repeat(4_000)}${'B'.repeat(4_000)}`
    const otherText = `${'C'.repeat(4_000)}${'r'.repeat(4_000)}${'D'.repeat(4_000)}`
    const shortText = 'd src'
    const early: OaiMessage = { role: 'user', content: 'keep-early-instruction' }
    const oldCall = toolCall('old', 'cat old.log')
    const oldTool = toolResult('old', oldText)
    const newCall: OaiMessage = {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'quiet', type: 'function', function: { name: 'ax', arguments: JSON.stringify({ script: 'cat quiet.log' }) } },
        { id: 'other', type: 'function', function: { name: 'ax', arguments: JSON.stringify({ script: 'cat other.log' }) } },
        { id: 'short', type: 'function', function: { name: 'ax', arguments: JSON.stringify({ script: 'pwd' }) } },
      ],
    }
    const quietTool = toolResult('quiet', quietText)
    const otherTool = toolResult('other', otherText)
    const shortTool = toolResult('short', shortText)
    const transcript = [early, oldCall, oldTool, newCall, quietTool, otherTool, shortTool]
    const snapshot = structuredClone(transcript)
    const contextWindow = 1_000_000

    const ordinary = fittedPayload(transcript, 'default', contextWindow)
    expect(ordinary.find((message) => message.tool_call_id === 'old')).toBe(oldTool)
    expect(ordinary.find((message) => message.tool_call_id === 'quiet')).toBe(quietTool)
    expect(ordinary.find((message) => message.tool_call_id === 'other')).toBe(otherTool)
    expect(ordinary.find((message) => message.tool_call_id === 'short')).toBe(shortTool)
    expect(JSON.stringify(ordinary)).not.toContain('truncated')

    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(oldTool.content).toBe(oldText)
    expect(quietTool.content).toBe(quietText)
    expect(otherTool.content).toBe(otherText)
    expect(shortTool.content).toBe(shortText)
    expect(payload.find((message) => message.tool_call_id === 'old')).toBe(oldTool)
    expect(payload.find((message) => message.tool_call_id === 'quiet')?.content).toBe(overflowExcerpt(quietText))
    expect(payload.find((message) => message.tool_call_id === 'other')?.content).toBe(overflowExcerpt(otherText))
    expect(payload.find((message) => message.tool_call_id === 'short')).toBe(shortTool)
    expect(String(payload.find((message) => message.tool_call_id === 'quiet')?.content)).not.toContain('q'.repeat(200))
    expect(String(payload.find((message) => message.tool_call_id === 'other')?.content)).not.toContain('r'.repeat(200))
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(payload[1]).toMatchObject({ role: 'system', content: LATEST_TRUNCATION_NOTICE })
    expect(String(payload[1]?.content)).not.toContain('Older tool results')
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('工具节选')
    expect(String(payload[2]?.content)).toBe(toolRoundNotice())
    expect(payload.some((message) => String(message.content).includes('Earlier conversation was omitted'))).toBe(false)
    expect(payload).toContain(early)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))
    expect(estimateMessages(payload)).toBeLessThan(estimateMessages(ordinary))
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(JSON.stringify(transcript)).not.toContain('truncated')

    const pending = [...transcript, { role: 'user' as const, content: 'now' }]
    const ordinaryPending = fittedPayload(pending, 'default', contextWindow)
    const preview = buildRequestPreview({
      transcript,
      user: 'now',
      model: 'test',
      contextWindow,
    })
    expect(ordinaryPending.find((message) => message.tool_call_id === 'quiet')?.content).toBe(quietText)
    expect(ordinaryPending.find((message) => message.tool_call_id === 'other')?.content).toBe(otherText)
    expect(preview.droppedMessages).toBe(0)
    expect(preview.droppedTurns).toBe(0)
    expect(preview.shortenedToolResults).toBe(0)
    expect(preview.estimatedTokens).toBe(estimateMessages(ordinaryPending))
    expect(preview.estimatedTokens).toBeGreaterThan(estimateMessages(overflowFitted(pending, contextWindow)))
    expect(previewSummary(preview)).not.toContain('缩短')
    expect(JSON.stringify(ordinaryPending)).toContain('q'.repeat(80))
    expect(JSON.stringify(ordinaryPending)).not.toContain('Tool results were truncated')
    expect(JSON.stringify(ordinaryPending)).not.toContain('Older tool results were truncated')
  })

  it('keeps a mid-log failure line when the overflow fit shortens the latest tool result', () => {
    const failedText = failedToolLog()
    const failedExcerpt = clipFailedWithin(failedText, OVERFLOW_TOOL_RESULT_KEEP_CHARS)
    expect(failedText.length).toBeGreaterThan(OVERFLOW_TOOL_RESULT_KEEP_CHARS)
    if (failedExcerpt == null) throw new Error('clipFailedWithin returned null')
    expect(failedExcerpt.length).toBeLessThan(failedText.length)
    expect(failedExcerpt).toContain('src/app.test.ts:12:1\nsuite > adds\nAssertionError: expected true to be false')
    expect(failedExcerpt).toContain('before later one\nbefore later two\nERROR: later boom')
    expect(failedExcerpt.indexOf('AssertionError: expected true to be false')).toBeLessThan(failedExcerpt.indexOf('ERROR: later boom'))
    expect(failedExcerpt).toContain('ONLY-AT-START')
    expect(failedExcerpt).toContain('ONLY-AT-END')
    expect(failedExcerpt).not.toContain('ONLY-IN-THE-MIDDLE')
    expect(failedExcerpt).not.toContain('\r')

    const failedCall = toolCall('failed', 'cat failed.log')
    const failedTool = toolResult('failed', failedText)
    const transcript = [{ role: 'user' as const, content: 'keep-early-instruction' }, failedCall, failedTool]
    const snapshot = structuredClone(transcript)
    const contextWindow = 1_000_000
    const ordinary = fittedPayload(transcript, 'default', contextWindow)
    expect(ordinary.find((message) => message.tool_call_id === 'failed')).toBe(failedTool)
    expect(JSON.stringify(ordinary)).not.toContain('truncated')

    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(failedTool.content).toBe(failedText)
    expect(payload.find((message) => message.tool_call_id === 'failed')?.content).toBe(failedExcerpt)
    expect(payload[1]).toMatchObject({ role: 'system', content: LATEST_TRUNCATION_NOTICE })
    expect(String(payload[1]?.content)).not.toContain('Older tool results')
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('工具节选')
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(JSON.stringify(transcript)).not.toContain('truncated')
    const pending = [...transcript, { role: 'user' as const, content: 'now' }]
    const preview = buildRequestPreview({
      transcript,
      user: 'now',
      model: 'test',
      contextWindow,
    })
    expect(preview.shortenedToolResults).toBe(0)
    expect(fittedPayload(pending, 'default', contextWindow).find((message) => message.tool_call_id === 'failed')).toBe(failedTool)
    expect(preview.estimatedTokens).toBe(estimateMessages(fittedPayload(pending, 'default', contextWindow)))
  })

  it('leaves the latest log whole when the overflow failure excerpt is not shorter', () => {
    const text = logWhoseFailureExcerptIsNotShorter()
    const failed = clipFailedWithin(text, OVERFLOW_TOOL_RESULT_KEEP_CHARS)
    expect(failed).not.toBeNull()
    expect((failed ?? '').length).toBeGreaterThanOrEqual(text.length)
    const headTail = overflowExcerpt(text)
    expect(headTail.length).toBeLessThan(text.length)
    expect(headTail).not.toBe(text)

    const call = toolCall('new', 'cat new.log')
    const tool = toolResult('new', text)
    const transcript = [call, tool]
    const snapshot = structuredClone(transcript)
    const payload = overflowFitted(transcript, 1_000_000)
    expect(transcript).toEqual(snapshot)
    expect(payload.find((message) => message.tool_call_id === 'new')).toBe(tool)
    expect(tool.content).toBe(text)
    expect(String(tool.content)).not.toContain('# +')
    expect(JSON.stringify(payload)).not.toContain('truncated')
    expect(fittedPayload(transcript, 'default', 1_000_000).find((message) => message.tool_call_id === 'new')).toBe(tool)
  })

  it('shortens latest tool text on the overflow fit and keeps the image part', () => {
    const picture = `data:image/png;base64,${'C'.repeat(400)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const textPart = { type: 'text' as const, text: toolText(8_000) }
    const call = toolCall('new', 'cat shot.log')
    const tool = toolResult('new', [textPart, imagePart])
    const transcript: OaiMessage[] = [call, tool]
    const snapshot = structuredClone(transcript)
    const contextWindow = 1_000_000
    expect(fittedPayload(transcript, 'default', contextWindow).find((message) => message.tool_call_id === 'new')).toBe(tool)

    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(textPart.text).toBe(toolText(8_000))
    expect(tool.content).toEqual([textPart, imagePart])
    const sent = payload.find((message) => message.tool_call_id === 'new')
    expect(sent?.content).toEqual([{ type: 'text', text: overflowExcerpt(textPart.text) }, imagePart])
    expect(Array.isArray(sent?.content) ? sent.content[1] : null).toBe(imagePart)
    expect(payload[1]).toMatchObject({ role: 'system', content: LATEST_TRUNCATION_NOTICE })
    expect(JSON.stringify(payload)).toContain(picture)
    expect(JSON.stringify(payload)).not.toContain('Earlier attached pictures were omitted')
  })

  it('drops an earlier image on the overflow fit and keeps the latest pictures', () => {
    const earlierPicture = `data:image/png;base64,${'A'.repeat(80)}`
    const latestPicture = `data:image/png;base64,${'B'.repeat(80)}`
    const earlier = pictureMessage('旧图', earlierPicture)
    const latest = pictureMessage('新图', latestPicture)
    // At the earlier-assistant cap, so the overflow fit does not excerpt them.
    // Together they still force that fit to drop the earlier picture. A single
    // earlier assistant over the cap would be excerpted and the picture could stay.
    const bulk = Array.from({ length: 12 }, () => ({ role: 'assistant' as const, content: '中'.repeat(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS) }))
    const call = toolCall('new', 'pwd')
    const tool = toolResult('new', 'd src')
    const transcript: OaiMessage[] = [earlier, ...bulk, latest, call, tool]
    const snapshot = structuredClone(transcript)
    const contextWindow = 32_768

    const ordinary = fittedPayload(transcript, 'default', contextWindow)
    expect(ordinary).toContain(earlier)
    expect(ordinary).toContain(latest)
    expect(ordinary).toContain(tool)
    expect(JSON.stringify(ordinary)).not.toContain('Earlier attached pictures were omitted')
    expect(estimateMessages(ordinary)).toBeLessThanOrEqual(promptBudget(contextWindow))

    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'deepseek/deepseek-v4.1-flash',
      contextWindow,
    })
    expect(preview.kept.filter((line) => line.label.includes('图片')).length).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(preview)).not.toContain('Earlier attached pictures were omitted')
    expect(JSON.stringify(preview)).not.toContain('base64')
    expect(JSON.stringify(preview)).not.toContain(earlierPicture)

    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(payload).not.toContain(earlier)
    expect(JSON.stringify(payload)).not.toContain(earlierPicture)
    expect(payload).toContain(latest)
    expect(payload).toContain(tool)
    expect(latest.content).toEqual([
      { type: 'text', text: '新图' },
      { type: 'image_url', image_url: { url: latestPicture } },
    ])
    const pictureNotice = payload.find((message) => message.role === 'system' && String(message.content).startsWith('Earlier attached pictures were omitted'))
    expect(pictureNotice?.content).toBe('Earlier attached pictures were omitted to fit the context window: 1 picture. You do not have those pictures. Do not assume you can still see them.')
    expect(String(pictureNotice?.content)).not.toContain('base64')
    expect(String(pictureNotice?.content)).not.toContain('data:image')
    expect(String(pictureNotice?.content)).not.toContain(earlierPicture)
    expect(String(pictureNotice?.content)).not.toContain(latestPicture)
    expect(messageLabel(pictureNotice ?? { role: 'system', content: '' })).toBe('图片说明')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))
    expect(JSON.stringify(transcript)).toContain(earlierPicture)
    expect(JSON.stringify(transcript)).toContain(latestPicture)
    expect(JSON.stringify(transcript)).not.toContain('Earlier attached pictures were omitted')

    const fitting = overflowFitted([earlier, latest], 1_000_000)
    expect(fitting).toContain(earlier)
    expect(fitting).toContain(latest)
    expect(JSON.stringify(fitting)).not.toContain('Earlier attached pictures were omitted')

    const textOnly = overflowFitted(
      [{ role: 'user', content: '旧'.repeat(30_000) }, { role: 'user', content: '现在' }],
      contextWindow,
    )
    expect(JSON.stringify(textOnly)).not.toContain('Earlier attached pictures were omitted')
    expect(textOnly.at(-1)?.content).toBe('现在')
  })

  it('shortens older and latest tool results to the overflow cap when the tighter fit would drop turns', () => {
    const oldText = toolText(8_000)
    const latestText = `${'A'.repeat(4_000)}${'q'.repeat(4_000)}${'B'.repeat(4_000)}`
    const early: OaiMessage = { role: 'user', content: `keep-early ${'U'.repeat(1_500)}` }
    const oldCall = toolCall('old', 'cat old.log')
    const newCall = toolCall('new', 'cat new.log')
    const oldTool = toolResult('old', oldText)
    const newTool = toolResult('new', latestText)
    const transcript = [early, oldCall, oldTool, newCall, newTool]
    const snapshot = structuredClone(transcript)
    const shrunk = [
      early,
      oldCall,
      toolResult('old', overflowExcerpt(oldText)),
      newCall,
      toolResult('new', overflowExcerpt(latestText)),
    ]
    const shrunkCost = estimateMessages([
      { role: 'system', content: systemPrompt() },
      { role: 'system', content: LATEST_TRUNCATION_NOTICE },
      { role: 'system', content: toolRoundNotice() },
      ...shrunk,
    ])
    const fullCost = estimateMessages([{ role: 'system', content: systemPrompt() }, { role: 'system', content: toolRoundNotice() }, ...transcript])
    const contextWindow = contextWindowCoveringOverflow(shrunkCost)
    expect(overflowPromptBudget(contextWindow)).toBeGreaterThanOrEqual(shrunkCost)
    expect(overflowPromptBudget(contextWindow)).toBeLessThan(fullCost)

    const ordinary = fittedPayload(transcript, 'default', contextWindow)
    expect(ordinary.find((message) => message.tool_call_id === 'new')).toBe(newTool)
    expect(newTool.content).toBe(latestText)

    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(payload[1]).toMatchObject({ role: 'system', content: LATEST_TRUNCATION_NOTICE })
    expect(String(payload[1]?.content)).not.toContain('Older tool results')
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('工具节选')
    expect(String(payload[2]?.content)).toBe(toolRoundNotice())
    expect(payload.some((message) => String(message.content).includes('Earlier conversation was omitted'))).toBe(false)
    expect(payload.find((message) => message.tool_call_id === 'old')?.content).toBe(overflowExcerpt(oldText))
    expect(payload.find((message) => message.tool_call_id === 'new')?.content).toBe(overflowExcerpt(latestText))
    expect(overflowExcerpt(oldText)).not.toBe(expectedExcerpt(oldText))
    expect(payload).toContain(early)
    expect(payload.at(-1)?.content).not.toBe(latestText)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(JSON.stringify(transcript)).not.toContain('truncated')
  })

  it('keeps the older-tool truncation notice when the overflow fit does not shorten the latest result', () => {
    const oldText = toolText(8_000)
    const latestText = 'd src'
    const early: OaiMessage = { role: 'user', content: `keep-early ${'U'.repeat(1_500)}` }
    const oldCall = toolCall('old', 'cat old.log')
    const newCall = toolCall('new', 'pwd')
    const oldTool = toolResult('old', oldText)
    const newTool = toolResult('new', latestText)
    const transcript = [early, oldCall, oldTool, newCall, newTool]
    const shrunk = [early, oldCall, toolResult('old', overflowExcerpt(oldText)), newCall, newTool]
    const shrunkCost = estimateMessages([
      { role: 'system', content: systemPrompt() },
      { role: 'system', content: TRUNCATION_NOTICE },
      { role: 'system', content: toolRoundNotice() },
      ...shrunk,
    ])
    const fullCost = estimateMessages([{ role: 'system', content: systemPrompt() }, { role: 'system', content: toolRoundNotice() }, ...transcript])
    const contextWindow = contextWindowCoveringOverflow(shrunkCost)
    expect(overflowPromptBudget(contextWindow)).toBeGreaterThanOrEqual(shrunkCost)
    expect(overflowPromptBudget(contextWindow)).toBeLessThan(fullCost)

    const payload = overflowFitted(transcript, contextWindow)
    expect(payload[1]).toMatchObject({ role: 'system', content: TRUNCATION_NOTICE })
    expect(String(payload[1]?.content).startsWith('Older tool results were truncated')).toBe(true)
    expect(payload.find((message) => message.tool_call_id === 'old')?.content).toBe(overflowExcerpt(oldText))
    expect(payload.find((message) => message.tool_call_id === 'new')).toBe(newTool)
    expect(payload).toContain(early)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))
    expect(JSON.stringify(transcript)).not.toContain('truncated')
    expect(JSON.stringify(transcript)).not.toContain('# +')
  })

  it('leaves a huge latest user message whole on the ordinary fit and preview', () => {
    expect(OVERFLOW_USER_TEXT_KEEP_CHARS).toBeGreaterThanOrEqual(TOOL_RESULT_KEEP_CHARS)
    expect(OVERFLOW_USER_TEXT_KEEP_CHARS).toBeGreaterThan(OVERFLOW_TOOL_RESULT_KEEP_CHARS)
    const text = 'U'.repeat(OVERFLOW_USER_TEXT_KEEP_CHARS + 5_000)
    const picture = `data:image/png;base64,${'A'.repeat(40)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const latest: OaiMessage = { role: 'user', content: [{ type: 'text', text }, imagePart] }
    const transcript: OaiMessage[] = [{ role: 'user', content: 'old' }, latest]
    const payload = fittedPayload(transcript, 'default', 32_768)
    expect(payload).toContain(latest)
    expect(payload.at(-1)).toBe(latest)
    expect(JSON.stringify(latest.content)).toContain(text)
    expect(JSON.stringify(latest.content)).not.toContain('# +')
    expect(JSON.stringify(payload)).not.toContain(USER_EXCERPT_NOTICE)

    const pending = pendingTranscript([{ role: 'user', content: 'old' }], text, [], 'test')
    const ordinary = fittedPayload(pending, 'default', 32_768)
    expect(ordinary.at(-1)?.content).toBe(text)
    const tightOrdinary = fittedPayload(pending, 'default', 4_096)
    expect(tightOrdinary.at(-1)?.content).toBe(text)
    expect(JSON.stringify(tightOrdinary)).not.toContain(USER_EXCERPT_NOTICE)
    const preview = buildRequestPreview({
      transcript: [{ role: 'user', content: 'old' }],
      user: text,
      model: 'test',
      contextWindow: 32_768,
    })
    expect(preview.estimatedTokens).toBe(estimateMessages(ordinary))
    expect(preview.droppedMessages).toBe(0)
    expect(preview.shortenedToolResults).toBe(0)
    expect(JSON.stringify(preview)).not.toContain(USER_EXCERPT_NOTICE)
    expect(JSON.stringify(preview)).not.toContain('base64')
    expect(preview.kept.at(-1)?.tokens).toBe(estimateMessages([{ role: 'user', content: text }]))
  })

  it('excerpts an over-cap latest user message on the overflow fit and leaves a short one whole', () => {
    const over = `${'H'.repeat(2_000)}${'m'.repeat(8_000)}TAILMARK${'T'.repeat(2_000)}`
    const exact = 'E'.repeat(OVERFLOW_USER_TEXT_KEEP_CHARS)
    const short = '现在'
    expect(over.length).toBeGreaterThan(OVERFLOW_USER_TEXT_KEEP_CHARS)
    expect(userTextExcerpt(over).length).toBeLessThan(over.length)
    expect(userTextExcerpt(over)).not.toContain('TAILMARK')
    expect(userTextExcerpt(over)).not.toContain('m'.repeat(200))

    const overTranscript: OaiMessage[] = [{ role: 'user', content: 'keep-early' }, { role: 'user', content: over }]
    const overSnapshot = structuredClone(overTranscript)
    const ordinary = fittedPayload(overTranscript, 'default', 1_000_000)
    expect(ordinary.at(-1)?.content).toBe(over)
    expect(JSON.stringify(ordinary)).not.toContain(USER_EXCERPT_NOTICE)

    const payload = overflowFitted(overTranscript, 1_000_000)
    expect(overTranscript).toEqual(overSnapshot)
    expect(payload.at(-1)?.content).toBe(userTextExcerpt(over))
    expect(payload).toContain(overTranscript[0])
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(payload[1]).toMatchObject({ role: 'system', content: USER_EXCERPT_NOTICE })
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('用户节选')
    expect(String(payload[1]?.content)).not.toContain('base64')
    expect(String(payload[1]?.content)).not.toContain('data:image')
    expect(String(payload[1]?.content)).not.toContain('Tool results were truncated')
    expect(String(payload[2]?.content)).toBe(toolRoundNotice())
    expect(payload.some((message) => String(message.content).includes('Earlier conversation was omitted'))).toBe(false)
    expect(JSON.stringify(overTranscript)).not.toContain(USER_EXCERPT_NOTICE)
    expect(JSON.stringify(overTranscript)).not.toContain('# +')

    for (const text of [exact, short]) {
      const transcript: OaiMessage[] = [{ role: 'user', content: text }]
      const sent = overflowFitted(transcript, 1_000_000)
      expect(sent.at(-1)?.content).toBe(text)
      expect(sent.at(-1)).toBe(transcript[0])
      expect(JSON.stringify(sent)).not.toContain(USER_EXCERPT_NOTICE)
    }

    const preview = buildRequestPreview({
      transcript: [{ role: 'user', content: 'keep-early' }],
      user: over,
      model: 'test',
      contextWindow: 1_000_000,
    })
    const pending = pendingTranscript([{ role: 'user', content: 'keep-early' }], over, [], 'test')
    expect(fittedPayload(pending, 'default', 1_000_000).at(-1)?.content).toBe(over)
    expect(preview.estimatedTokens).toBe(estimateMessages(fittedPayload(pending, 'default', 1_000_000)))
    expect(preview.shortenedToolResults).toBe(0)
    expect(JSON.stringify(preview)).not.toContain(USER_EXCERPT_NOTICE)
  })

  it('excerpts latest user text on the overflow fit and keeps the latest pictures', () => {
    const picture = `data:image/png;base64,${'B'.repeat(80)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const text = `${'A'.repeat(4_000)}${'q'.repeat(4_000)}${'B'.repeat(4_000)}`
    const textPart = { type: 'text' as const, text }
    const shortPart = { type: 'text' as const, text: '短说明' }
    const earlier = 'E'.repeat(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)
    const early: OaiMessage = { role: 'user', content: earlier }
    const latest: OaiMessage = { role: 'user', content: [textPart, imagePart, shortPart] }
    const transcript = [early, latest]
    const snapshot = structuredClone(transcript)
    const contextWindow = 1_000_000
    expect(fittedPayload(transcript, 'default', contextWindow)).toContain(latest)
    expect(fittedPayload(transcript, 'default', contextWindow).at(-1)).toBe(latest)

    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(textPart.text).toBe(text)
    expect(latest.content).toEqual([textPart, imagePart, shortPart])
    expect(payload).toContain(early)
    expect(early.content).toBe(earlier)
    const sent = payload.at(-1)
    expect(sent?.content).toEqual([
      { type: 'text', text: userTextExcerpt(text) },
      imagePart,
      shortPart,
    ])
    expect(Array.isArray(sent?.content) ? sent.content[1] : null).toBe(imagePart)
    expect(Array.isArray(sent?.content) ? sent.content[2] : null).toBe(shortPart)
    const notice = payload.find((message) => message.role === 'system' && String(message.content).startsWith('The latest user message was excerpted'))
    expect(notice?.content).toBe(USER_EXCERPT_NOTICE)
    expect(String(notice?.content)).not.toContain('base64')
    expect(String(notice?.content)).not.toContain('data:image')
    expect(String(notice?.content)).not.toContain(picture)
    expect(String(notice?.content)).not.toContain(text)
    expect(JSON.stringify(payload)).toContain(picture)
    expect(JSON.stringify(payload)).not.toContain('Earlier attached pictures were omitted')
    expect(JSON.stringify(payload)).not.toContain('Tool results were truncated')
    expect(JSON.stringify(transcript)).toContain(picture)
    expect(JSON.stringify(transcript)).toContain(text)
    expect(JSON.stringify(transcript)).not.toContain(USER_EXCERPT_NOTICE)
  })

  it('keeps a mid-log failure line when the overflow fit excerpts the latest user message', () => {
    const text = failedToolLog()
    const failed = clipFailedWithin(text, OVERFLOW_USER_TEXT_KEEP_CHARS)
    expect(text.length).toBeGreaterThan(OVERFLOW_USER_TEXT_KEEP_CHARS)
    if (failed == null) throw new Error('clipFailedWithin returned null')
    expect(failed.length).toBeLessThan(text.length)
    expect(failed).toContain('AssertionError: expected true to be false')
    expect(failed).toContain('ERROR: later boom')
    expect(failed).not.toContain('ONLY-IN-THE-MIDDLE')
    expect(failed).not.toContain('\r')
    const transcript: OaiMessage[] = [{ role: 'user', content: text }]
    const snapshot = structuredClone(transcript)
    const payload = overflowFitted(transcript, 1_000_000)
    expect(transcript).toEqual(snapshot)
    expect(payload.at(-1)?.content).toBe(failed)
    expect(payload[1]).toMatchObject({ role: 'system', content: USER_EXCERPT_NOTICE })
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(JSON.stringify(transcript)).not.toContain(USER_EXCERPT_NOTICE)
    expect(fittedPayload(transcript, 'default', 1_000_000).at(-1)?.content).toBe(text)
  })

  it('leaves the latest user text whole when the overflow failure excerpt is not shorter', () => {
    const text = logWhoseFailureExcerptIsNotShorter(OVERFLOW_USER_TEXT_KEEP_CHARS)
    const failed = clipFailedWithin(text, OVERFLOW_USER_TEXT_KEEP_CHARS)
    expect(failed).not.toBeNull()
    expect((failed ?? '').length).toBeGreaterThanOrEqual(text.length)
    const transcript: OaiMessage[] = [{ role: 'user', content: text }]
    const payload = overflowFitted(transcript, 1_000_000)
    expect(payload.at(-1)?.content).toBe(text)
    expect(payload.at(-1)).toBe(transcript[0])
    expect(text).not.toContain('# +')
    expect(JSON.stringify(payload)).not.toContain(USER_EXCERPT_NOTICE)
  })

  it('keeps a separate user-text notice when the overflow fit also shortens the latest tool result', () => {
    const toolBody = `${'A'.repeat(4_000)}${'q'.repeat(4_000)}${'B'.repeat(4_000)}`
    const userBody = `${'C'.repeat(4_000)}${'r'.repeat(4_000)}${'D'.repeat(4_000)}`
    const call = toolCall('new', 'cat new.log')
    const tool = toolResult('new', toolBody)
    const user: OaiMessage = { role: 'user', content: userBody }
    const transcript = [call, tool, user]
    const snapshot = structuredClone(transcript)
    const contextWindow = 1_000_000
    const ordinary = fittedPayload(transcript, 'default', contextWindow)
    expect(ordinary.find((message) => message.tool_call_id === 'new')).toBe(tool)
    expect(ordinary.at(-1)).toBe(user)
    expect(JSON.stringify(ordinary)).not.toContain('truncated')
    expect(JSON.stringify(ordinary)).not.toContain(USER_EXCERPT_NOTICE)

    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(tool.content).toBe(toolBody)
    expect(user.content).toBe(userBody)
    expect(payload.find((message) => message.tool_call_id === 'new')?.content).toBe(overflowExcerpt(toolBody))
    expect(payload.at(-1)?.content).toBe(userTextExcerpt(userBody))
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(payload[1]).toMatchObject({ role: 'system', content: LATEST_TRUNCATION_NOTICE })
    expect(payload[2]).toMatchObject({ role: 'system', content: USER_EXCERPT_NOTICE })
    expect(String(payload[1]?.content)).not.toContain('latest user message')
    expect(String(payload[2]?.content)).not.toContain('Tool results')
    expect(String(payload[2]?.content)).not.toContain('base64')
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('工具节选')
    expect(messageLabel(payload[2] ?? { role: 'system', content: '' })).toBe('用户节选')
    expect(String(payload[3]?.content)).toBe(toolRoundNotice())
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(JSON.stringify(transcript)).not.toContain('truncated')
    expect(JSON.stringify(transcript)).not.toContain(USER_EXCERPT_NOTICE)
  })

  it('excerpts an over-cap earlier user message on the overflow fit and leaves the latest user message whole', () => {
    expect(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS).toBe(TOOL_RESULT_KEEP_CHARS)
    expect(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS).toBeLessThan(OVERFLOW_USER_TEXT_KEEP_CHARS)
    const firstText = `${'H'.repeat(900)}EARLIERUSER${'T'.repeat(900)}`
    const secondText = `${'A'.repeat(900)}SECONDUSER${'B'.repeat(900)}`
    const latestText = 'L'.repeat(OVERFLOW_USER_TEXT_KEEP_CHARS)
    expect(firstText.length).toBeGreaterThan(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)
    expect(secondText.length).toBeGreaterThan(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)
    expect(latestText.length).toBeLessThanOrEqual(OVERFLOW_USER_TEXT_KEEP_CHARS)
    expect(earlierUserTextExcerpt(firstText)).not.toContain('EARLIERUSER')
    expect(earlierUserTextExcerpt(secondText)).not.toContain('SECONDUSER')

    const earlierPicture = `data:image/png;base64,${'P'.repeat(40)}`
    const latestPicture = `data:image/png;base64,${'Q'.repeat(40)}`
    const earlierImage = { type: 'image_url' as const, image_url: { url: earlierPicture } }
    const latestImage = { type: 'image_url' as const, image_url: { url: latestPicture } }
    const shortPart = { type: 'text' as const, text: '短说明' }
    const firstTextPart = { type: 'text' as const, text: firstText }
    const first: OaiMessage = { role: 'user', content: [firstTextPart, earlierImage, shortPart] }
    const second: OaiMessage = { role: 'user', content: secondText }
    const assistantText = `old reply ${'C'.repeat(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)}`
    const call = assistantCall('old', 'write', '{"path":"a.txt"}', assistantText)
    const tool = toolResult('old', 'wrote old')
    const latest: OaiMessage = { role: 'user', content: [{ type: 'text', text: latestText }, latestImage] }
    const transcript = [first, second, call, tool, latest]
    const snapshot = structuredClone(transcript)
    const contextWindow = 1_000_000

    const ordinary = fittedPayload(transcript, 'default', contextWindow)
    expect(ordinary).toContain(first)
    expect(ordinary).toContain(second)
    expect(ordinary).toContain(latest)
    expect(userTextNotices(ordinary)).toEqual([])

    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(first.content).toEqual([firstTextPart, earlierImage, shortPart])
    expect(second.content).toBe(secondText)
    expect(latest.content).toEqual([{ type: 'text', text: latestText }, latestImage])
    const sentFirst = payload.find((message) => Array.isArray(message.content) && message.content.some((part) => part.type === 'image_url' && part.image_url.url === earlierPicture))
    expect(sentFirst?.content).toEqual([
      { type: 'text', text: earlierUserTextExcerpt(firstText) },
      earlierImage,
      shortPart,
    ])
    expect(Array.isArray(sentFirst?.content) ? sentFirst.content[1] : null).toBe(earlierImage)
    expect(Array.isArray(sentFirst?.content) ? sentFirst.content[2] : null).toBe(shortPart)
    const sentSecond = payload.find((message) => message.role === 'user' && typeof message.content === 'string' && message.content.includes('# +'))
    expect(sentSecond?.content).toBe(earlierUserTextExcerpt(secondText))
    expect(payload).toContain(latest)
    expect(payload).toContain(call)
    expect(payload).toContain(tool)
    expect(call.content).toBe(assistantText)
    expect(call.tool_calls?.[0]).toMatchObject({ id: 'old', type: 'function', function: { name: 'write', arguments: '{"path":"a.txt"}' } })
    expect(JSON.stringify(payload)).toContain(earlierPicture)
    expect(JSON.stringify(payload)).toContain(latestPicture)
    expect(userTextNotices(payload)).toEqual([EARLIER_USER_EXCERPT_NOTICE])
    expect(payload[1]).toMatchObject({ role: 'system', content: EARLIER_USER_EXCERPT_NOTICE })
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('用户节选')
    expect(String(payload[1]?.content)).not.toMatch(/\blatest\b/)
    expect(String(payload[1]?.content)).not.toContain('EARLIERUSER')
    expect(String(payload[1]?.content)).not.toContain('SECONDUSER')
    expect(String(payload[1]?.content)).not.toContain(latestText.slice(0, 40))
    expect(String(payload[1]?.content)).not.toContain('base64')
    expect(String(payload[1]?.content)).not.toContain('data:image')
    expect(String(payload[1]?.content)).not.toContain('Tool results')
    expect(String(payload[1]?.content)).not.toContain('tool-call arguments')
    expect(JSON.stringify(payload)).not.toContain(USER_EXCERPT_NOTICE)
    expect(JSON.stringify(payload)).not.toContain(BOTH_USER_EXCERPT_NOTICE)
    expect(String(payload[2]?.content)).toBe(toolRoundNotice())
    expect(JSON.stringify(transcript)).not.toContain(EARLIER_USER_EXCERPT_NOTICE)
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))
    expect(estimateMessages(payload)).toBeLessThan(estimateMessages(ordinary))
  })

  it('uses one notice when the overflow fit excerpts both an earlier user message and the latest user message', () => {
    const earlierText = `${'E'.repeat(900)}EARLIERBODY${'F'.repeat(900)}`
    const latestText = `${'L'.repeat(2_000)}${'m'.repeat(4_000)}LATESTBODY${'R'.repeat(2_000)}`
    expect(earlierText.length).toBeGreaterThan(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)
    expect(latestText.length).toBeGreaterThan(OVERFLOW_USER_TEXT_KEEP_CHARS)
    const earlier: OaiMessage = { role: 'user', content: earlierText }
    const latest: OaiMessage = { role: 'user', content: latestText }
    const transcript = [earlier, latest]
    const snapshot = structuredClone(transcript)
    const payload = overflowFitted(transcript, 1_000_000)
    expect(transcript).toEqual(snapshot)
    expect(payload.find((message) => message.role === 'user' && message !== latest)?.content).toBe(earlierUserTextExcerpt(earlierText))
    expect(payload.at(-1)?.content).toBe(userTextExcerpt(latestText))
    expect(userTextNotices(payload)).toEqual([BOTH_USER_EXCERPT_NOTICE])
    expect(payload[1]).toMatchObject({ role: 'system', content: BOTH_USER_EXCERPT_NOTICE })
    expect(String(payload[1]?.content)).not.toMatch(/\blatest\b/)
    expect(String(payload[1]?.content)).not.toMatch(/\bearlier\b/i)
    expect(String(payload[1]?.content)).not.toContain('EARLIERBODY')
    expect(String(payload[1]?.content)).not.toContain('LATESTBODY')
    expect(String(payload[1]?.content)).not.toContain('base64')
    expect(String(payload[1]?.content)).toContain('They are incomplete')
    expect(String(payload[1]?.content)).toContain('Do not treat them as the full text')
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('用户节选')
    expect(JSON.stringify(payload)).not.toContain(USER_EXCERPT_NOTICE)
    expect(JSON.stringify(payload)).not.toContain(EARLIER_USER_EXCERPT_NOTICE)
    expect(JSON.stringify(transcript)).not.toContain(BOTH_USER_EXCERPT_NOTICE)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(1_000_000))
  })

  it('leaves under-cap earlier user text whole and adds no user-text excerpt notice', () => {
    const exact = 'E'.repeat(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)
    const short = '早'
    const latestExact = 'L'.repeat(OVERFLOW_USER_TEXT_KEEP_CHARS)
    const latestOverEarlier = 'M'.repeat(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS + 1)
    expect(latestOverEarlier.length).toBeLessThanOrEqual(OVERFLOW_USER_TEXT_KEEP_CHARS)
    const exactMessage: OaiMessage = { role: 'user', content: exact }
    const shortMessage: OaiMessage = { role: 'user', content: short }
    const latest: OaiMessage = { role: 'user', content: latestExact }
    const payload = overflowFitted([exactMessage, shortMessage, latest], 1_000_000)
    expect(payload).toContain(exactMessage)
    expect(payload).toContain(shortMessage)
    expect(payload).toContain(latest)
    expect(exact).not.toContain('# +')
    expect(userTextNotices(payload)).toEqual([])

    const overEarlier: OaiMessage = { role: 'user', content: '短' }
    const stillLatest: OaiMessage = { role: 'user', content: latestOverEarlier }
    const sent = overflowFitted([overEarlier, stillLatest], 1_000_000)
    expect(sent).toContain(overEarlier)
    expect(sent).toContain(stillLatest)
    expect(userTextNotices(sent)).toEqual([])
  })

  it('leaves an oversized earlier user message whole on the ordinary fit and the compose preview', () => {
    const earlierText = 'E'.repeat(OVERFLOW_USER_TEXT_KEEP_CHARS + 5_000)
    const picture = `data:image/png;base64,${'P'.repeat(40)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const earlier: OaiMessage = { role: 'user', content: [{ type: 'text', text: earlierText }, imagePart] }
    const transcript: OaiMessage[] = [earlier]
    const ordinary = fittedPayload(transcript, 'default', 1_000_000)
    expect(ordinary).toContain(earlier)
    expect(JSON.stringify(earlier.content)).toContain(earlierText)
    expect(JSON.stringify(earlier.content)).not.toContain('# +')
    expect(userTextNotices(ordinary)).toEqual([])
    expect(JSON.stringify(ordinary)).toContain(picture)

    const tight = fittedPayload([...transcript, { role: 'user', content: '现在' }], 'default', 4_096)
    const kept = tight.find((message) => message.role === 'user' && Array.isArray(message.content))
    if (kept) {
      expect(kept).toBe(earlier)
      expect(JSON.stringify(kept.content)).not.toContain('# +')
    }
    expect(userTextNotices(tight)).toEqual([])

    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow: 1_000_000,
    })
    const pending = pendingTranscript(transcript, '现在', [], 'test')
    const ordinaryPending = fittedPayload(pending, 'default', 1_000_000)
    expect(ordinaryPending).toContain(earlier)
    expect(preview.estimatedTokens).toBe(estimateMessages(ordinaryPending))
    expect(preview.shortenedToolResults).toBe(0)
    expect(userTextNotices(ordinaryPending)).toEqual([])
    expect(JSON.stringify(preview)).not.toContain(EARLIER_USER_EXCERPT_NOTICE)
    expect(JSON.stringify(preview)).not.toContain(BOTH_USER_EXCERPT_NOTICE)
    expect(JSON.stringify(preview)).not.toContain(USER_EXCERPT_NOTICE)
    expect(JSON.stringify(preview)).not.toContain('base64')
  })

  it('excerpts earlier user text with the same failure clip or head and tail', () => {
    const failedText = failedToolLog()
    const failed = clipFailedWithin(failedText, OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)
    expect(failedText.length).toBeGreaterThan(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)
    if (failed == null) throw new Error('clipFailedWithin returned null')
    expect(failed.length).toBeLessThan(failedText.length)
    expect(failed).toContain('AssertionError: expected true to be false')
    expect(failed).toContain('ERROR: later boom')
    expect(failed).not.toContain('ONLY-IN-THE-MIDDLE')

    const plain = `${'H'.repeat(900)}PLAINSECRET${'T'.repeat(900)}`
    expect(clipFailedWithin(plain, OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)).toBeNull()
    const headTail = earlierUserTextExcerpt(plain)
    expect(headTail).toContain('\n# +')
    expect(headTail).not.toContain('PLAINSECRET')
    expect(headTail.length).toBeLessThan(plain.length)

    const notShorter = logWhoseFailureExcerptIsNotShorter(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)
    const notShorterClip = clipFailedWithin(notShorter, OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)
    expect(notShorterClip).not.toBeNull()
    expect((notShorterClip ?? '').length).toBeGreaterThanOrEqual(notShorter.length)

    const failedMessage: OaiMessage = { role: 'user', content: failedText }
    const plainMessage: OaiMessage = { role: 'user', content: plain }
    const wholeMessage: OaiMessage = { role: 'user', content: notShorter }
    const latest: OaiMessage = { role: 'user', content: '现在' }
    const transcript = [failedMessage, plainMessage, wholeMessage, latest]
    const snapshot = structuredClone(transcript)
    const payload = overflowFitted(transcript, 1_000_000)
    expect(transcript).toEqual(snapshot)
    expect(payload.find((message) => message.role === 'user' && message.content === failed)?.content).toBe(failed)
    expect(payload.find((message) => message.role === 'user' && message.content === headTail)?.content).toBe(headTail)
    expect(payload).toContain(wholeMessage)
    expect(payload).toContain(latest)
    expect(userTextNotices(payload)).toEqual([EARLIER_USER_EXCERPT_NOTICE])
    expect(String(payload[1]?.content)).not.toContain('AssertionError')
    expect(String(payload[1]?.content)).not.toContain('PLAINSECRET')
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(fittedPayload(transcript, 'default', 1_000_000)).toContain(failedMessage)

    const onlyWhole = overflowFitted([wholeMessage, latest], 1_000_000)
    expect(onlyWhole).toContain(wholeMessage)
    expect(userTextNotices(onlyWhole)).toEqual([])
  })

  it('omits the earlier-user excerpt notice when the fit drops every shortened earlier user message', () => {
    const firstText = 'E'.repeat(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS + 2_000)
    const secondText = 'S'.repeat(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS + 2_000)
    expect(firstText.length).toBeGreaterThan(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)
    expect(secondText.length).toBeGreaterThan(OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS)
    const first: OaiMessage = { role: 'user', content: firstText }
    const second: OaiMessage = { role: 'user', content: secondText }
    const bulk: OaiMessage = { role: 'assistant', content: '中'.repeat(40_000) }
    const latest: OaiMessage = { role: 'user', content: '现在' }
    const roomy = overflowFitted([first, second, latest], 1_000_000)
    expect(roomy.find((message) => message.role === 'user' && message.content === earlierUserTextExcerpt(firstText))).toBeTruthy()
    expect(roomy.find((message) => message.role === 'user' && message.content === earlierUserTextExcerpt(secondText))).toBeTruthy()
    expect(userTextNotices(roomy)).toEqual([EARLIER_USER_EXCERPT_NOTICE])
    const transcript = [first, second, bulk, latest]
    const snapshot = structuredClone(transcript)
    const contextWindow = 32_768
    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(first.content).toBe(firstText)
    expect(second.content).toBe(secondText)
    expect(payload.at(-1)).toBe(latest)
    expect(payload).not.toContain(first)
    expect(payload).not.toContain(second)
    expect(userTextNotices(payload)).toEqual([])
    expect(payload.some((message) => String(message.content).includes('Earlier conversation was omitted'))).toBe(true)
    expect(JSON.stringify(payload)).not.toContain(EARLIER_USER_EXCERPT_NOTICE)
    expect(JSON.stringify(payload)).not.toContain(BOTH_USER_EXCERPT_NOTICE)
    expect(JSON.stringify(payload)).not.toContain(USER_EXCERPT_NOTICE)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))

    const hugeLatest: OaiMessage = { role: 'user', content: 'L'.repeat(OVERFLOW_USER_TEXT_KEEP_CHARS + 4_000) }
    const both = overflowFitted([first, bulk, hugeLatest], contextWindow)
    expect(both.at(-1)?.content).toBe(userTextExcerpt(String(hugeLatest.content)))
    expect(both).not.toContain(first)
    expect(userTextNotices(both)).toEqual([USER_EXCERPT_NOTICE])
    expect(JSON.stringify(both)).not.toContain('Earlier user messages were excerpted')
    expect(JSON.stringify(both)).not.toContain(BOTH_USER_EXCERPT_NOTICE)
    expect(both.some((message) => String(message.content).includes('Earlier conversation was omitted'))).toBe(true)
    expect(estimateMessages(both)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))
    expect(JSON.stringify([first, bulk, hugeLatest])).not.toContain(USER_EXCERPT_NOTICE)
  })

  it('leaves a huge latest tool-call arguments string whole on the ordinary fit and preview', () => {
    expect(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS).toBe(TOOL_RESULT_KEEP_CHARS)
    expect(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS).toBeGreaterThan(OVERFLOW_TOOL_RESULT_KEEP_CHARS)
    const longArgs = toolCallArgsBlob()
    const earlierArgs = `${'E'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS + 400)}`
    const picture = `data:image/png;base64,${'P'.repeat(40)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const earlier = assistantCall('old', 'write', earlierArgs, 'old write')
    const earlierTool = toolResult('old', 'wrote old')
    const latest = assistantCall('big', 'ax', longArgs, 'C'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS + 40))
    const latestTool = toolResult('big', [{ type: 'text', text: 'ok' }, imagePart])
    const transcript = [earlier, earlierTool, latest, latestTool]
    const ordinary = fittedPayload(transcript, 'default', 1_000_000)
    expect(ordinary).toContain(latest)
    expect(ordinary).toContain(earlier)
    expect(ordinary.find((message) => message.tool_calls?.[0]?.id === 'big')?.tool_calls?.[0]?.function.arguments).toBe(longArgs)
    expect(ordinary.find((message) => message.tool_calls?.[0]?.id === 'old')?.tool_calls?.[0]?.function.arguments).toBe(earlierArgs)
    expect(JSON.stringify(ordinary)).not.toContain(TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(ordinary)).not.toContain(EARLIER_TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(ordinary)).not.toContain(BOTH_TOOL_CALL_ARGS_NOTICE)
    expect(longArgs).not.toContain('# +')
    expect(earlierArgs).not.toContain('# +')

    const tight = fittedPayload(transcript, 'default', 4_096)
    expect(tight).toContain(latest)
    expect(tight.find((message) => message.tool_calls?.[0]?.id === 'big')?.tool_calls?.[0]?.function.arguments).toBe(longArgs)
    expect(JSON.stringify(tight)).toContain(picture)
    expect(JSON.stringify(tight)).not.toContain(TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(tight)).not.toContain(EARLIER_TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(tight)).not.toContain(BOTH_TOOL_CALL_ARGS_NOTICE)

    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow: 1_000_000,
    })
    const ordinaryPending = fittedPayload(pendingTranscript(transcript, '现在', [], 'test'), 'default', 1_000_000)
    expect(ordinaryPending.at(-1)?.content).toBe('现在')
    expect(ordinaryPending.find((message) => message.tool_calls?.[0]?.id === 'big')?.tool_calls?.[0]?.function.arguments).toBe(longArgs)
    expect(preview.estimatedTokens).toBe(estimateMessages(ordinaryPending))
    expect(preview.droppedMessages).toBe(0)
    expect(preview.shortenedToolResults).toBe(0)
    expect(JSON.stringify(preview)).not.toContain(TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(preview)).not.toContain(EARLIER_TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(preview)).not.toContain(BOTH_TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(preview)).not.toContain('base64')
    expect(preview.kept.find((line) => line.label === 'ax')?.tokens).toBe(estimateMessages([latest]))
  })

  it('excerpts over-cap latest tool-call arguments on the overflow fit and leaves short ones whole', () => {
    const longArgs = toolCallArgsBlob()
    const exactArgs = 'E'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    const shortArgs = '{"script":"pwd"}'
    const earlierArgs = '{"path":"old.txt","note":"EARLIERARGS"}'
    const barely = 'b'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS + 1)
    expect(longArgs.length).toBeGreaterThan(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    expect(earlierArgs.length).toBeLessThanOrEqual(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    expect(toolCallArgsExcerpt(longArgs)).not.toContain('ARGSECRET')
    expect(toolCallArgsExcerpt(longArgs)).not.toContain('base64')

    const assistantText = 'C'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS + 80)
    const assistantPicture = `data:image/png;base64,${'Q'.repeat(24)}`
    const assistantContent = [
      { type: 'text' as const, text: assistantText },
      { type: 'image_url' as const, image_url: { url: assistantPicture } },
    ]
    const picture = `data:image/png;base64,${'P'.repeat(40)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const earlier: OaiMessage = {
      role: 'assistant',
      content: 'old write',
      tool_calls: [{ id: 'old', type: 'function', function: { name: 'write', arguments: earlierArgs } }],
    }
    const earlierTool = toolResult('old', 'wrote old')
    const exactCall = { id: 'exact', type: 'function' as const, function: { name: 'read', arguments: exactArgs } }
    const shortCall = { id: 'short', type: 'function' as const, function: { name: 'ax', arguments: shortArgs } }
    const barelyCall = { id: 'barely', type: 'function' as const, function: { name: 'ax', arguments: barely } }
    const bigCall = { id: 'big', type: 'function' as const, function: { name: 'ax', arguments: longArgs } }
    const latest: OaiMessage = {
      role: 'assistant',
      content: assistantContent,
      tool_calls: [bigCall, exactCall, shortCall, barelyCall],
    }
    const exactTool = toolResult('exact', 'exact')
    const shortTool = toolResult('short', [{ type: 'text', text: 'ok' }, imagePart])
    const barelyTool = toolResult('barely', 'barely')
    const bigTool = toolResult('big', 'wrote')
    const transcript = [earlier, earlierTool, latest, bigTool, exactTool, shortTool, barelyTool]
    const snapshot = structuredClone(transcript)
    const contextWindow = 1_000_000

    const ordinary = fittedPayload(transcript, 'default', contextWindow)
    expect(ordinary).toContain(latest)
    expect(ordinary).toContain(earlier)
    expect(JSON.stringify(ordinary)).not.toContain(TOOL_CALL_ARGS_NOTICE)

    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(latest.tool_calls?.[0]?.function.arguments).toBe(longArgs)
    expect(earlier.tool_calls?.[0]?.function.arguments).toBe(earlierArgs)
    expect(payload).toContain(earlier)
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'old')).toBe(earlier)
    const sent = payload.find((message) => message.tool_calls?.some((call) => call.id === 'big'))
    expect(sent?.content).toBe(assistantContent)
    expect(sent?.tool_calls?.[0]).toMatchObject({ id: 'big', type: 'function', function: { name: 'ax', arguments: toolCallArgsExcerpt(longArgs) } })
    expect(sent?.tool_calls?.[1]).toBe(exactCall)
    expect(sent?.tool_calls?.[2]).toBe(shortCall)
    expect(sent?.tool_calls?.[3]).toBe(barelyCall)
    expect(payload.find((message) => message.tool_call_id === 'short')).toBe(shortTool)
    expect(payload.find((message) => message.tool_call_id === 'big')).toBe(bigTool)
    expect(JSON.stringify(payload)).toContain(picture)
    expect(JSON.stringify(payload)).toContain(assistantPicture)
    expect(JSON.stringify(payload)).not.toContain('Earlier attached pictures were omitted')
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(payload[1]).toMatchObject({ role: 'system', content: TOOL_CALL_ARGS_NOTICE })
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('参数节选')
    expect(String(payload[1]?.content)).not.toContain('base64')
    expect(String(payload[1]?.content)).not.toContain('data:image')
    expect(String(payload[1]?.content)).not.toContain('ARGSECRET')
    expect(String(payload[1]?.content)).not.toContain('EARLIERARGS')
    expect(String(payload[1]?.content)).not.toContain('Tool results')
    expect(String(payload[1]?.content)).not.toContain('latest user message')
    expect(String(payload[2]?.content)).toBe(toolRoundNotice())
    expect(payload.some((message) => String(message.content).includes('Earlier conversation was omitted'))).toBe(false)
    expect(JSON.stringify(transcript)).not.toContain(TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))
    expect(estimateMessages(payload)).toBeLessThan(estimateMessages(ordinary))

    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow,
    })
    const pending = pendingTranscript(transcript, '现在', [], 'test')
    expect(fittedPayload(pending, 'default', contextWindow).find((message) => message.tool_calls?.some((call) => call.id === 'big'))?.tool_calls?.[0]?.function.arguments).toBe(longArgs)
    expect(preview.estimatedTokens).toBe(estimateMessages(fittedPayload(pending, 'default', contextWindow)))
    expect(preview.shortenedToolResults).toBe(0)
    expect(JSON.stringify(preview)).not.toContain(TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(preview)).not.toContain('base64')
  })

  it('adds the arguments notice only when a latest tool-call arguments string was shortened', () => {
    const exact = 'E'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    const short = '{"script":"pwd"}'
    for (const args of [exact, short]) {
      const call = assistantCall('c', 'ax', args, null)
      const tool = toolResult('c', 'ok')
      const sent = overflowFitted([call, tool], 1_000_000)
      expect(sent.find((message) => message.tool_calls?.[0]?.id === 'c')).toBe(call)
      expect(sent.find((message) => message.tool_calls)?.tool_calls?.[0]?.function.arguments).toBe(args)
      expect(JSON.stringify(sent)).not.toContain(TOOL_CALL_ARGS_NOTICE)
    }
  })

  it('keeps a mid-log failure line when the overflow fit excerpts latest tool-call arguments', () => {
    const args = failedToolLog()
    const failed = clipFailedWithin(args, OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    expect(args.length).toBeGreaterThan(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    if (failed == null) throw new Error('clipFailedWithin returned null')
    expect(failed.length).toBeLessThan(args.length)
    expect(failed).toContain('AssertionError: expected true to be false')
    expect(failed).toContain('ERROR: later boom')
    expect(failed).not.toContain('ONLY-IN-THE-MIDDLE')
    const call = assistantCall('big', 'ax', args, 'wrote')
    const tool = toolResult('big', 'ok')
    const transcript = [call, tool]
    const snapshot = structuredClone(transcript)
    const payload = overflowFitted(transcript, 1_000_000)
    expect(transcript).toEqual(snapshot)
    expect(payload.find((message) => message.tool_calls)?.tool_calls?.[0]?.function.arguments).toBe(failed)
    expect(payload.find((message) => message.tool_calls)?.content).toBe('wrote')
    expect(payload[1]).toMatchObject({ role: 'system', content: TOOL_CALL_ARGS_NOTICE })
    expect(String(payload[1]?.content)).not.toContain('base64')
    expect(String(payload[1]?.content)).not.toContain('AssertionError')
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(JSON.stringify(transcript)).not.toContain(TOOL_CALL_ARGS_NOTICE)
    expect(fittedPayload(transcript, 'default', 1_000_000).find((message) => message.tool_calls)?.tool_calls?.[0]?.function.arguments).toBe(args)
  })

  it('leaves latest tool-call arguments whole when the overflow failure excerpt is not shorter', () => {
    const args = logWhoseFailureExcerptIsNotShorter(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    const failed = clipFailedWithin(args, OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    expect(failed).not.toBeNull()
    expect((failed ?? '').length).toBeGreaterThanOrEqual(args.length)
    const headTail = toolCallArgsExcerpt(args)
    expect(headTail.length).toBeLessThan(args.length)
    const call = assistantCall('big', 'ax', args, null)
    const tool = toolResult('big', 'ok')
    const transcript = [call, tool]
    const payload = overflowFitted(transcript, 1_000_000)
    expect(payload).toContain(call)
    expect(call.tool_calls?.[0]?.function.arguments).toBe(args)
    expect(args).not.toContain('# +')
    expect(JSON.stringify(payload)).not.toContain(TOOL_CALL_ARGS_NOTICE)
  })

  it('keeps a separate arguments notice when the overflow fit also excerpts the latest tool result and user text', () => {
    const args = toolCallArgsBlob()
    const toolBody = `${'A'.repeat(4_000)}${'q'.repeat(4_000)}${'B'.repeat(4_000)}`
    const userBody = `${'C'.repeat(4_000)}${'r'.repeat(4_000)}${'D'.repeat(4_000)}`
    const call = assistantCall('new', 'ax', args, null)
    const tool = toolResult('new', toolBody)
    const user: OaiMessage = { role: 'user', content: userBody }
    const transcript = [call, tool, user]
    const snapshot = structuredClone(transcript)
    const payload = overflowFitted(transcript, 1_000_000)
    expect(transcript).toEqual(snapshot)
    expect(call.tool_calls?.[0]?.function.arguments).toBe(args)
    expect(tool.content).toBe(toolBody)
    expect(user.content).toBe(userBody)
    expect(payload.find((message) => message.tool_calls)?.tool_calls?.[0]?.function.arguments).toBe(toolCallArgsExcerpt(args))
    expect(payload.find((message) => message.tool_call_id === 'new')?.content).toBe(overflowExcerpt(toolBody))
    expect(payload.at(-1)?.content).toBe(userTextExcerpt(userBody))
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(payload[1]).toMatchObject({ role: 'system', content: LATEST_TRUNCATION_NOTICE })
    expect(payload[2]).toMatchObject({ role: 'system', content: USER_EXCERPT_NOTICE })
    expect(payload[3]).toMatchObject({ role: 'system', content: TOOL_CALL_ARGS_NOTICE })
    expect(String(payload[1]?.content)).not.toContain('tool-call arguments')
    expect(String(payload[1]?.content)).not.toContain('latest user message')
    expect(String(payload[2]?.content)).not.toContain('tool-call arguments')
    expect(String(payload[2]?.content)).not.toContain('Tool results')
    expect(String(payload[3]?.content)).not.toContain('Tool results')
    expect(String(payload[3]?.content)).not.toContain('latest user message')
    expect(String(payload[3]?.content)).not.toContain('base64')
    expect(String(payload[3]?.content)).not.toContain('ARGSECRET')
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('工具节选')
    expect(messageLabel(payload[2] ?? { role: 'system', content: '' })).toBe('用户节选')
    expect(messageLabel(payload[3] ?? { role: 'system', content: '' })).toBe('参数节选')
    expect(String(payload[4]?.content)).toBe(toolRoundNotice())
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(JSON.stringify(transcript)).not.toContain(TOOL_CALL_ARGS_NOTICE)
  })

  it('excerpts oversized earlier tool-call arguments on the overflow fit and leaves short latest arguments whole', () => {
    const firstArgs = `${'W'.repeat(900)}EARLIERARGS${'V'.repeat(900)}`
    const secondArgs = `${'A'.repeat(900)}SECONDARGS${'B'.repeat(900)}`
    const exactArgs = 'E'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    const latestArgs = '{"script":"pwd"}'
    expect(firstArgs.length).toBeGreaterThan(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    expect(secondArgs.length).toBeGreaterThan(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    expect(toolCallArgsExcerpt(firstArgs)).not.toContain('EARLIERARGS')
    expect(toolCallArgsExcerpt(secondArgs)).not.toContain('SECONDARGS')

    const assistantText = `old write ${'C'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)}`
    const assistantPicture = `data:image/png;base64,${'Q'.repeat(24)}`
    const assistantContent = [
      { type: 'text' as const, text: assistantText },
      { type: 'image_url' as const, image_url: { url: assistantPicture } },
    ]
    const toolPicture = `data:image/png;base64,${'P'.repeat(40)}`
    const toolImage = { type: 'image_url' as const, image_url: { url: toolPicture } }
    const latestPicture = `data:image/png;base64,${'L'.repeat(24)}`
    const latestImage = { type: 'image_url' as const, image_url: { url: latestPicture } }
    const exactCall = { id: 'exact', type: 'function' as const, function: { name: 'read', arguments: exactArgs } }
    const firstCall = { id: 'old', type: 'function' as const, function: { name: 'write', arguments: firstArgs } }
    const earlier: OaiMessage = {
      role: 'assistant',
      content: assistantContent,
      tool_calls: [firstCall, exactCall],
    }
    const earlierTool = toolResult('old', [{ type: 'text', text: 'wrote old' }, toolImage])
    const exactTool = toolResult('exact', 'exact')
    const second = assistantCall('mid', 'ax', secondArgs, 'middle write')
    const secondTool = toolResult('mid', 'wrote mid')
    const latest = assistantCall('new', 'ax', latestArgs, 'done')
    const latestTool = toolResult('new', [{ type: 'text', text: 'ok' }, latestImage])
    const transcript = [earlier, earlierTool, exactTool, second, secondTool, latest, latestTool]
    const snapshot = structuredClone(transcript)
    const contextWindow = 1_000_000

    const ordinary = fittedPayload(transcript, 'default', contextWindow)
    expect(ordinary).toContain(earlier)
    expect(ordinary).toContain(second)
    expect(ordinary).toContain(latest)
    expect(argumentNotices(ordinary)).toEqual([])

    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(earlier.tool_calls?.[0]?.function.arguments).toBe(firstArgs)
    expect(second.tool_calls?.[0]?.function.arguments).toBe(secondArgs)
    expect(latest.tool_calls?.[0]?.function.arguments).toBe(latestArgs)
    const sentEarlier = payload.find((message) => message.tool_calls?.some((call) => call.id === 'old'))
    expect(sentEarlier?.content).toEqual([
      { type: 'text', text: earlierAssistantTextExcerpt(assistantText) },
      assistantContent[1],
    ])
    expect(Array.isArray(sentEarlier?.content) ? sentEarlier.content[1] : null).toBe(assistantContent[1])
    expect(sentEarlier?.tool_calls?.[0]).toMatchObject({ id: 'old', type: 'function', function: { name: 'write', arguments: toolCallArgsExcerpt(firstArgs) } })
    expect(sentEarlier?.tool_calls?.[1]).toBe(exactCall)
    const sentSecond = payload.find((message) => message.tool_calls?.some((call) => call.id === 'mid'))
    expect(sentSecond?.content).toBe('middle write')
    expect(sentSecond?.tool_calls?.[0]).toMatchObject({ id: 'mid', type: 'function', function: { name: 'ax', arguments: toolCallArgsExcerpt(secondArgs) } })
    expect(payload.find((message) => message.tool_calls?.some((call) => call.id === 'new'))).toBe(latest)
    expect(payload.find((message) => message.tool_call_id === 'old')).toBe(earlierTool)
    expect(payload.find((message) => message.tool_call_id === 'new')).toBe(latestTool)
    expect(JSON.stringify(payload)).toContain(assistantPicture)
    expect(JSON.stringify(payload)).toContain(toolPicture)
    expect(JSON.stringify(payload)).toContain(latestPicture)
    expect(argumentNotices(payload)).toEqual([EARLIER_TOOL_CALL_ARGS_NOTICE])
    expect(payload[1]).toMatchObject({ role: 'system', content: EARLIER_TOOL_CALL_ARGS_NOTICE })
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('参数节选')
    expect(String(payload[1]?.content)).not.toContain('latest')
    expect(String(payload[1]?.content)).not.toContain('EARLIERARGS')
    expect(String(payload[1]?.content)).not.toContain('SECONDARGS')
    expect(String(payload[1]?.content)).not.toContain('base64')
    expect(String(payload[1]?.content)).not.toContain('data:image')
    expect(String(payload[1]?.content)).not.toContain('Tool results')
    expect(String(payload[1]?.content)).not.toContain('latest user message')
    expect(payload[2]).toMatchObject({ role: 'system', content: EARLIER_ASSISTANT_EXCERPT_NOTICE })
    expect(String(payload[2]?.content)).not.toContain('old write')
    expect(String(payload[2]?.content)).not.toContain('base64')
    expect(String(payload[3]?.content)).toBe(toolRoundNotice())
    expect(JSON.stringify(transcript)).not.toContain(EARLIER_TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))
    expect(estimateMessages(payload)).toBeLessThan(estimateMessages(ordinary))
  })

  it('uses one notice when the overflow fit excerpts both earlier and latest tool-call arguments', () => {
    const earlierArgs = toolCallArgsBlob()
    const latestArgs = `${'L'.repeat(900)}LATESTARGS${'R'.repeat(900)}`
    expect(earlierArgs.length).toBeGreaterThan(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    expect(latestArgs.length).toBeGreaterThan(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    const earlier = assistantCall('old', 'write', earlierArgs, 'old write')
    const earlierTool = toolResult('old', 'wrote old')
    const latest = assistantCall('big', 'ax', latestArgs, 'wrote')
    const latestTool = toolResult('big', 'ok')
    const transcript = [earlier, earlierTool, latest, latestTool]
    const snapshot = structuredClone(transcript)
    const payload = overflowFitted(transcript, 1_000_000)
    expect(transcript).toEqual(snapshot)
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'old')?.tool_calls?.[0]?.function.arguments).toBe(toolCallArgsExcerpt(earlierArgs))
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'big')?.tool_calls?.[0]?.function.arguments).toBe(toolCallArgsExcerpt(latestArgs))
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'old')?.content).toBe('old write')
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'big')?.content).toBe('wrote')
    expect(argumentNotices(payload)).toEqual([BOTH_TOOL_CALL_ARGS_NOTICE])
    expect(payload[1]).toMatchObject({ role: 'system', content: BOTH_TOOL_CALL_ARGS_NOTICE })
    expect(String(payload[1]?.content)).not.toMatch(/\blatest\b/)
    expect(String(payload[1]?.content)).not.toMatch(/\bearlier\b/i)
    expect(String(payload[1]?.content)).not.toContain('ARGSECRET')
    expect(String(payload[1]?.content)).not.toContain('LATESTARGS')
    expect(String(payload[1]?.content)).not.toContain('base64')
    expect(String(payload[1]?.content)).toContain('They are incomplete')
    expect(String(payload[1]?.content)).toContain('Do not treat them as the full arguments')
    expect(String(payload[1]?.content)).toContain('Re-read the file or re-run the tool if you need the missing part.')
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('参数节选')
    expect(JSON.stringify(payload)).not.toContain(TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(payload)).not.toContain(EARLIER_TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(transcript)).not.toContain(BOTH_TOOL_CALL_ARGS_NOTICE)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(1_000_000))
  })

  it('leaves under-cap earlier tool-call arguments whole and adds no arguments notice', () => {
    const exact = 'E'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    const barely = 'b'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS + 1)
    const latestArgs = '{"script":"pwd"}'
    const exactCall = { id: 'exact', type: 'function' as const, function: { name: 'read', arguments: exact } }
    const barelyCall = { id: 'barely', type: 'function' as const, function: { name: 'write', arguments: barely } }
    const earlier: OaiMessage = {
      role: 'assistant',
      content: 'old write',
      tool_calls: [exactCall, barelyCall],
    }
    const latest = assistantCall('new', 'ax', latestArgs, null)
    const transcript = [earlier, toolResult('exact', 'exact'), toolResult('barely', 'barely'), latest, toolResult('new', 'ok')]
    const payload = overflowFitted(transcript, 1_000_000)
    expect(payload).toContain(earlier)
    expect(payload).toContain(latest)
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'exact')?.tool_calls?.[0]).toBe(exactCall)
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'exact')?.tool_calls?.[1]).toBe(barelyCall)
    expect(argumentNotices(payload)).toEqual([])
    expect(exact).not.toContain('# +')
    expect(barely).not.toContain('# +')
    expect(latestArgs).not.toContain('# +')
  })

  it('leaves an oversized earlier arguments string whole on the ordinary fit and the compose preview', () => {
    const earlierArgs = `${'E'.repeat(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS + 400)}`
    const picture = `data:image/png;base64,${'P'.repeat(40)}`
    const earlier = assistantCall('old', 'write', earlierArgs, 'old write')
    const earlierTool = toolResult('old', [{ type: 'text', text: 'wrote old' }, { type: 'image_url', image_url: { url: picture } }])
    const latest = assistantCall('new', 'ax', '{"script":"pwd"}', 'done')
    const transcript = [earlier, earlierTool, latest, toolResult('new', 'ok')]
    const ordinary = fittedPayload(transcript, 'default', 1_000_000)
    expect(ordinary).toContain(earlier)
    expect(ordinary).toContain(earlierTool)
    expect(ordinary.find((message) => message.tool_calls?.[0]?.id === 'old')?.tool_calls?.[0]?.function.arguments).toBe(earlierArgs)
    expect(argumentNotices(ordinary)).toEqual([])
    expect(JSON.stringify(ordinary)).toContain(picture)

    const tight = fittedPayload(transcript, 'default', 4_096)
    const keptEarlier = tight.find((message) => message.tool_calls?.[0]?.id === 'old')
    if (keptEarlier) {
      expect(keptEarlier.tool_calls?.[0]?.function.arguments).toBe(earlierArgs)
    }
    expect(argumentNotices(tight)).toEqual([])

    const preview = buildRequestPreview({
      transcript,
      user: '现在',
      model: 'test',
      contextWindow: 1_000_000,
    })
    const pending = pendingTranscript(transcript, '现在', [], 'test')
    const ordinaryPending = fittedPayload(pending, 'default', 1_000_000)
    expect(ordinaryPending.find((message) => message.tool_calls?.[0]?.id === 'old')?.tool_calls?.[0]?.function.arguments).toBe(earlierArgs)
    expect(preview.estimatedTokens).toBe(estimateMessages(ordinaryPending))
    expect(preview.shortenedToolResults).toBe(0)
    expect(argumentNotices(ordinaryPending)).toEqual([])
    expect(JSON.stringify(preview)).not.toContain(EARLIER_TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(preview)).not.toContain(BOTH_TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(preview)).not.toContain(TOOL_CALL_ARGS_NOTICE)
    expect(JSON.stringify(preview)).not.toContain('base64')
  })

  it('excerpts earlier tool-call arguments with the same failure clip or head and tail', () => {
    const failedArgs = failedToolLog()
    const failed = clipFailedWithin(failedArgs, OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    expect(failedArgs.length).toBeGreaterThan(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    if (failed == null) throw new Error('clipFailedWithin returned null')
    expect(failed.length).toBeLessThan(failedArgs.length)
    expect(failed).toContain('AssertionError: expected true to be false')
    expect(failed).toContain('ERROR: later boom')
    expect(failed).not.toContain('ONLY-IN-THE-MIDDLE')

    const plainArgs = toolCallArgsBlob()
    expect(clipFailedWithin(plainArgs, OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)).toBeNull()
    const headTail = toolCallArgsExcerpt(plainArgs)
    expect(headTail).toContain('\n# +')
    expect(headTail).not.toContain('ARGSECRET')
    expect(headTail.length).toBeLessThan(plainArgs.length)

    const notShorter = logWhoseFailureExcerptIsNotShorter(OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    const notShorterClip = clipFailedWithin(notShorter, OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS)
    expect(notShorterClip).not.toBeNull()
    expect((notShorterClip ?? '').length).toBeGreaterThanOrEqual(notShorter.length)
    expect(toolCallArgsExcerpt(notShorter).length).toBeLessThan(notShorter.length)

    const failedCall = assistantCall('failed', 'ax', failedArgs, 'failed write')
    const plainCall = assistantCall('plain', 'write', plainArgs, 'plain write')
    const wholeCall = assistantCall('whole', 'ax', notShorter, 'left whole')
    const latest = assistantCall('new', 'ax', '{"script":"pwd"}', 'done')
    const transcript = [
      failedCall,
      toolResult('failed', 'failed'),
      plainCall,
      toolResult('plain', 'plain'),
      wholeCall,
      toolResult('whole', 'whole'),
      latest,
      toolResult('new', 'ok'),
    ]
    const snapshot = structuredClone(transcript)
    const payload = overflowFitted(transcript, 1_000_000)
    expect(transcript).toEqual(snapshot)
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'failed')?.tool_calls?.[0]?.function.arguments).toBe(failed)
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'failed')?.content).toBe('failed write')
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'plain')?.tool_calls?.[0]?.function.arguments).toBe(headTail)
    expect(payload).toContain(wholeCall)
    expect(wholeCall.tool_calls?.[0]?.function.arguments).toBe(notShorter)
    expect(payload).toContain(latest)
    expect(argumentNotices(payload)).toEqual([EARLIER_TOOL_CALL_ARGS_NOTICE])
    expect(String(payload[1]?.content)).not.toContain('AssertionError')
    expect(String(payload[1]?.content)).not.toContain('ARGSECRET')
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(fittedPayload(transcript, 'default', 1_000_000).find((message) => message.tool_calls?.[0]?.id === 'failed')?.tool_calls?.[0]?.function.arguments).toBe(failedArgs)

    const onlyWhole = overflowFitted([wholeCall, toolResult('whole', 'whole'), latest, toolResult('new', 'ok')], 1_000_000)
    expect(onlyWhole).toContain(wholeCall)
    expect(argumentNotices(onlyWhole)).toEqual([])
  })

  it('keeps the earlier-arguments notice beside tool-result, user-text, and picture notices', () => {
    const earlierArgs = toolCallArgsBlob()
    const toolBody = `${'A'.repeat(4_000)}${'q'.repeat(4_000)}${'B'.repeat(4_000)}`
    const userBody = `${'C'.repeat(4_000)}${'r'.repeat(4_000)}${'D'.repeat(4_000)}`
    const earlier = assistantCall('old', 'write', earlierArgs, 'old write')
    const earlierTool = toolResult('old', 'wrote old')
    const latest = assistantCall('new', 'ax', '{"script":"pwd"}', null)
    const latestTool = toolResult('new', toolBody)
    const user: OaiMessage = { role: 'user', content: userBody }
    const transcript = [earlier, earlierTool, latest, latestTool, user]
    const snapshot = structuredClone(transcript)
    const payload = overflowFitted(transcript, 1_000_000)
    expect(transcript).toEqual(snapshot)
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'old')?.tool_calls?.[0]?.function.arguments).toBe(toolCallArgsExcerpt(earlierArgs))
    expect(payload.find((message) => message.tool_calls?.[0]?.id === 'new')).toBe(latest)
    expect(payload.find((message) => message.tool_call_id === 'new')?.content).toBe(overflowExcerpt(toolBody))
    expect(payload.at(-1)?.content).toBe(userTextExcerpt(userBody))
    expect(argumentNotices(payload)).toEqual([EARLIER_TOOL_CALL_ARGS_NOTICE])
    expect(payload[1]).toMatchObject({ role: 'system', content: LATEST_TRUNCATION_NOTICE })
    expect(payload[2]).toMatchObject({ role: 'system', content: USER_EXCERPT_NOTICE })
    expect(payload[3]).toMatchObject({ role: 'system', content: EARLIER_TOOL_CALL_ARGS_NOTICE })
    expect(String(payload[1]?.content)).not.toContain('tool-call arguments')
    expect(String(payload[2]?.content)).not.toContain('tool-call arguments')
    expect(String(payload[3]?.content)).not.toContain('Tool results')
    expect(String(payload[3]?.content)).not.toContain('latest user message')
    expect(messageLabel(payload[3] ?? { role: 'system', content: '' })).toBe('参数节选')
    expect(String(payload[4]?.content)).toBe(toolRoundNotice())
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(1_000_000))

    const earlierPicture = `data:image/png;base64,${'A'.repeat(80)}`
    const latestPicture = `data:image/png;base64,${'B'.repeat(80)}`
    const earlierImage = pictureMessage('旧图', earlierPicture)
    const latestImage = pictureMessage('新图', latestPicture)
    const bulk = Array.from({ length: 12 }, () => ({ role: 'assistant' as const, content: '中'.repeat(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS) }))
    const pictureTranscript = [
      earlierImage,
      ...bulk,
      earlier,
      earlierTool,
      latestImage,
      latest,
      toolResult('new', 'd src'),
    ]
    const pictureSnapshot = structuredClone(pictureTranscript)
    const contextWindow = 32_768
    const pictured = overflowFitted(pictureTranscript, contextWindow)
    expect(pictureTranscript).toEqual(pictureSnapshot)
    expect(earlier.tool_calls?.[0]?.function.arguments).toBe(earlierArgs)
    const pictureNotice = pictured.find((message) => message.role === 'system' && String(message.content).startsWith('Earlier attached pictures were omitted'))
    const argsNotice = pictured.find((message) => message.role === 'system' && String(message.content).includes('arguments were excerpted'))
    expect(pictureNotice?.content).toBe('Earlier attached pictures were omitted to fit the context window: 1 picture. You do not have those pictures. Do not assume you can still see them.')
    expect(argsNotice?.content).toBe(EARLIER_TOOL_CALL_ARGS_NOTICE)
    expect(pictureNotice).not.toBe(argsNotice)
    expect(String(pictureNotice?.content)).not.toContain('tool-call arguments')
    expect(String(argsNotice?.content)).not.toContain('picture')
    expect(String(argsNotice?.content)).not.toContain('base64')
    expect(JSON.stringify(pictured)).toContain(latestPicture)
    expect(JSON.stringify(pictured)).not.toContain(earlierPicture)
    const keptEarlier = pictured.find((message) => message.tool_calls?.some((call) => call.id === 'old'))
    if (keptEarlier) {
      expect(keptEarlier.tool_calls?.[0]?.function.arguments).toBe(toolCallArgsExcerpt(earlierArgs))
    }
    expect(estimateMessages(pictured)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))
    expect(fittedPayload(pictureTranscript, 'default', contextWindow)).toContain(earlierImage)
    expect(argumentNotices(fittedPayload(pictureTranscript, 'default', contextWindow))).toEqual([])
    expect(JSON.stringify(pictureTranscript)).not.toContain(EARLIER_TOOL_CALL_ARGS_NOTICE)
  })

  it('excerpts an over-cap earlier assistant message on the overflow fit and leaves the latest assistant whole', () => {
    expect(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS).toBe(TOOL_RESULT_KEEP_CHARS)
    const firstText = `${'H'.repeat(900)}EARLIERASSIST${'T'.repeat(900)}`
    const secondText = `${'A'.repeat(900)}SECONDASSIST${'B'.repeat(900)}`
    const latestText = 'L'.repeat(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS + 400)
    expect(firstText.length).toBeGreaterThan(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS)
    expect(secondText.length).toBeGreaterThan(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS)
    expect(latestText.length).toBeGreaterThan(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS)
    expect(earlierAssistantTextExcerpt(firstText)).not.toContain('EARLIERASSIST')
    expect(earlierAssistantTextExcerpt(secondText)).not.toContain('SECONDASSIST')

    const picture = `data:image/png;base64,${'P'.repeat(40)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const shortPart = { type: 'text' as const, text: '短说明' }
    const firstTextPart = { type: 'text' as const, text: firstText }
    const call = { id: 'old', type: 'function' as const, function: { name: 'write', arguments: '{"path":"a.txt"}' } }
    const first: OaiMessage = {
      role: 'assistant',
      content: [firstTextPart, imagePart, shortPart],
      tool_calls: [call],
    }
    const firstTool = toolResult('old', 'wrote old')
    const second: OaiMessage = { role: 'assistant', content: secondText }
    const exact: OaiMessage = { role: 'assistant', content: 'E'.repeat(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS) }
    const latest: OaiMessage = {
      role: 'assistant',
      content: latestText,
      tool_calls: [{ id: 'new', type: 'function', function: { name: 'ax', arguments: '{"script":"pwd"}' } }],
    }
    const latestTool = toolResult('new', 'ok')
    const user: OaiMessage = { role: 'user', content: '现在' }
    const transcript = [first, firstTool, second, exact, latest, latestTool, user]
    const snapshot = structuredClone(transcript)
    const contextWindow = 1_000_000

    const ordinary = fittedPayload(transcript, 'default', contextWindow)
    expect(ordinary).toContain(first)
    expect(ordinary).toContain(second)
    expect(ordinary).toContain(exact)
    expect(ordinary).toContain(latest)
    expect(assistantTextNotices(ordinary)).toEqual([])

    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(first.content).toEqual([firstTextPart, imagePart, shortPart])
    expect(second.content).toBe(secondText)
    expect(latest.content).toBe(latestText)
    const sentFirst = payload.find((message) => message.tool_calls?.some((item) => item.id === 'old'))
    expect(sentFirst?.content).toEqual([
      { type: 'text', text: earlierAssistantTextExcerpt(firstText) },
      imagePart,
      shortPart,
    ])
    expect(Array.isArray(sentFirst?.content) ? sentFirst.content[1] : null).toBe(imagePart)
    expect(Array.isArray(sentFirst?.content) ? sentFirst.content[2] : null).toBe(shortPart)
    expect(sentFirst?.tool_calls).toBe(first.tool_calls)
    expect(sentFirst?.tool_calls?.[0]).toBe(call)
    expect(sentFirst?.tool_calls?.[0]).toMatchObject({ id: 'old', type: 'function', function: { name: 'write', arguments: '{"path":"a.txt"}' } })
    const sentSecond = payload.find((message) => message.role === 'assistant' && typeof message.content === 'string' && message.content.includes('# +'))
    expect(sentSecond?.content).toBe(earlierAssistantTextExcerpt(secondText))
    expect(payload).toContain(exact)
    expect(exact.content).not.toContain('# +')
    expect(payload).toContain(latest)
    expect(payload).toContain(latestTool)
    expect(payload).toContain(user)
    expect(payload).toContain(firstTool)
    expect(JSON.stringify(payload)).toContain(picture)
    expect(assistantTextNotices(payload)).toEqual([EARLIER_ASSISTANT_EXCERPT_NOTICE])
    expect(payload[1]).toMatchObject({ role: 'system', content: EARLIER_ASSISTANT_EXCERPT_NOTICE })
    expect(messageLabel(payload[1] ?? { role: 'system', content: '' })).toBe('助手节选')
    expect(String(payload[1]?.content)).not.toContain('EARLIERASSIST')
    expect(String(payload[1]?.content)).not.toContain('SECONDASSIST')
    expect(String(payload[1]?.content)).not.toContain(latestText.slice(0, 40))
    expect(String(payload[1]?.content)).not.toContain('base64')
    expect(String(payload[1]?.content)).not.toContain('data:image')
    expect(String(payload[1]?.content)).not.toContain('Tool results')
    expect(String(payload[1]?.content)).not.toContain('tool-call arguments')
    expect(String(payload[1]?.content)).not.toContain('user message')
    expect(userTextNotices(payload)).toEqual([])
    expect(argumentNotices(payload)).toEqual([])
    expect(JSON.stringify(payload)).not.toContain('truncated')
    expect(String(payload[2]?.content)).toBe(toolRoundNotice())
    expect(JSON.stringify(transcript)).not.toContain(EARLIER_ASSISTANT_EXCERPT_NOTICE)
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))
    expect(estimateMessages(payload)).toBeLessThan(estimateMessages(ordinary))
  })

  it('leaves under-cap earlier assistant text whole and adds no assistant-text excerpt notice', () => {
    const exact = 'E'.repeat(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS)
    const short = '早'
    const latestOver = 'L'.repeat(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS + 80)
    const exactMessage: OaiMessage = { role: 'assistant', content: exact }
    const shortMessage: OaiMessage = { role: 'assistant', content: short }
    const latest: OaiMessage = { role: 'assistant', content: latestOver }
    const payload = overflowFitted([exactMessage, shortMessage, latest], 1_000_000)
    expect(payload).toContain(exactMessage)
    expect(payload).toContain(shortMessage)
    expect(payload).toContain(latest)
    expect(latest.content).toBe(latestOver)
    expect(exact).not.toContain('# +')
    expect(assistantTextNotices(payload)).toEqual([])
  })

  it('leaves an oversized earlier assistant message whole on the ordinary fit and the compose preview', () => {
    const earlierText = 'E'.repeat(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS + 5_000)
    const picture = `data:image/png;base64,${'P'.repeat(40)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const call = { id: 'old', type: 'function' as const, function: { name: 'write', arguments: '{"path":"a.txt"}' } }
    const earlier: OaiMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: earlierText }, imagePart],
      tool_calls: [call],
    }
    const latest: OaiMessage = { role: 'assistant', content: 'L'.repeat(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS + 100) }
    const transcript = [earlier, latest]
    const ordinary = fittedPayload(transcript, 'default', 1_000_000)
    expect(ordinary).toContain(earlier)
    expect(ordinary).toContain(latest)
    expect(JSON.stringify(earlier.content)).toContain(earlierText)
    expect(JSON.stringify(earlier.content)).not.toContain('# +')
    expect(assistantTextNotices(ordinary)).toEqual([])
    expect(JSON.stringify(ordinary)).toContain(picture)

    const tight = fittedPayload([...transcript, { role: 'user', content: '现在' }], 'default', 4_096)
    const kept = tight.find((message) => message.role === 'assistant' && Array.isArray(message.content))
    if (kept) {
      expect(kept).toBe(earlier)
      expect(JSON.stringify(kept.content)).not.toContain('# +')
    }
    expect(assistantTextNotices(tight)).toEqual([])

    const preview = buildRequestPreview({
      transcript: [earlier],
      user: '现在',
      model: 'test',
      contextWindow: 1_000_000,
    })
    const pending = pendingTranscript([earlier], '现在', [], 'test')
    const ordinaryPending = fittedPayload(pending, 'default', 1_000_000)
    expect(ordinaryPending).toContain(earlier)
    expect(preview.estimatedTokens).toBe(estimateMessages(ordinaryPending))
    expect(preview.shortenedToolResults).toBe(0)
    expect(assistantTextNotices(ordinaryPending)).toEqual([])
    expect(JSON.stringify(preview)).not.toContain(EARLIER_ASSISTANT_EXCERPT_NOTICE)
    expect(JSON.stringify(preview)).not.toContain('base64')
  })

  it('excerpts earlier assistant text with the same failure clip or head and tail', () => {
    const failedText = failedToolLog()
    const failed = clipFailedWithin(failedText, OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS)
    expect(failedText.length).toBeGreaterThan(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS)
    if (failed == null) throw new Error('clipFailedWithin returned null')
    expect(failed.length).toBeLessThan(failedText.length)
    expect(failed).toContain('AssertionError: expected true to be false')
    expect(failed).toContain('ERROR: later boom')
    expect(failed).not.toContain('ONLY-IN-THE-MIDDLE')

    const plain = `${'H'.repeat(900)}PLAINSECRET${'T'.repeat(900)}`
    expect(clipFailedWithin(plain, OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS)).toBeNull()
    const headTail = earlierAssistantTextExcerpt(plain)
    expect(headTail).toContain('\n# +')
    expect(headTail).not.toContain('PLAINSECRET')
    expect(headTail.length).toBeLessThan(plain.length)

    const notShorter = logWhoseFailureExcerptIsNotShorter(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS)
    const notShorterClip = clipFailedWithin(notShorter, OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS)
    expect(notShorterClip).not.toBeNull()
    expect((notShorterClip ?? '').length).toBeGreaterThanOrEqual(notShorter.length)

    const failedMessage: OaiMessage = { role: 'assistant', content: failedText }
    const plainMessage: OaiMessage = { role: 'assistant', content: plain }
    const wholeMessage: OaiMessage = { role: 'assistant', content: notShorter }
    const latest: OaiMessage = { role: 'assistant', content: '现在的回复' }
    const transcript = [failedMessage, plainMessage, wholeMessage, latest]
    const snapshot = structuredClone(transcript)
    const payload = overflowFitted(transcript, 1_000_000)
    expect(transcript).toEqual(snapshot)
    expect(payload.find((message) => message.role === 'assistant' && message.content === failed)?.content).toBe(failed)
    expect(payload.find((message) => message.role === 'assistant' && message.content === headTail)?.content).toBe(headTail)
    expect(payload).toContain(wholeMessage)
    expect(payload).toContain(latest)
    expect(assistantTextNotices(payload)).toEqual([EARLIER_ASSISTANT_EXCERPT_NOTICE])
    expect(String(payload[1]?.content)).not.toContain('AssertionError')
    expect(String(payload[1]?.content)).not.toContain('PLAINSECRET')
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(fittedPayload(transcript, 'default', 1_000_000)).toContain(failedMessage)

    const onlyWhole = overflowFitted([wholeMessage, latest], 1_000_000)
    expect(onlyWhole).toContain(wholeMessage)
    expect(assistantTextNotices(onlyWhole)).toEqual([])
  })

  it('omits the earlier-assistant excerpt notice when the fit drops every shortened earlier assistant message', () => {
    const firstText = 'E'.repeat(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS + 2_000)
    const secondText = 'S'.repeat(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS + 2_000)
    expect(firstText.length).toBeGreaterThan(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS)
    expect(secondText.length).toBeGreaterThan(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS)
    const first: OaiMessage = { role: 'assistant', content: firstText }
    const second: OaiMessage = { role: 'assistant', content: secondText }
    const latest: OaiMessage = { role: 'assistant', content: '中'.repeat(40_000) }
    const user: OaiMessage = { role: 'user', content: '现在' }
    const roomy = overflowFitted([first, second, latest, user], 1_000_000)
    expect(roomy.find((message) => message.role === 'assistant' && message.content === earlierAssistantTextExcerpt(firstText))).toBeTruthy()
    expect(roomy.find((message) => message.role === 'assistant' && message.content === earlierAssistantTextExcerpt(secondText))).toBeTruthy()
    expect(roomy).toContain(latest)
    expect(latest.content).toBe('中'.repeat(40_000))
    expect(assistantTextNotices(roomy)).toEqual([EARLIER_ASSISTANT_EXCERPT_NOTICE])

    const transcript = [first, second, latest, user]
    const snapshot = structuredClone(transcript)
    const contextWindow = 32_768
    const payload = overflowFitted(transcript, contextWindow)
    expect(transcript).toEqual(snapshot)
    expect(first.content).toBe(firstText)
    expect(second.content).toBe(secondText)
    expect(latest.content).toBe('中'.repeat(40_000))
    expect(payload.at(-1)).toBe(user)
    expect(payload).not.toContain(latest)
    expect(payload).not.toContain(first)
    expect(payload).not.toContain(second)
    expect(assistantTextNotices(payload)).toEqual([])
    expect(payload.some((message) => String(message.content).includes('Earlier conversation was omitted'))).toBe(true)
    expect(JSON.stringify(payload)).not.toContain(EARLIER_ASSISTANT_EXCERPT_NOTICE)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(contextWindow))
  })

  it('keeps the earlier-assistant notice beside tool-result, user-text, and tool-call notices', () => {
    const earlierText = `${'H'.repeat(900)}ASSISTBODY${'T'.repeat(900)}`
    const latestText = 'L'.repeat(OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS + 200)
    const args = toolCallArgsBlob()
    const picture = `data:image/png;base64,${'Q'.repeat(24)}`
    const imagePart = { type: 'image_url' as const, image_url: { url: picture } }
    const earlierCall = { id: 'old', type: 'function' as const, function: { name: 'write', arguments: args } }
    const earlier: OaiMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: earlierText }, imagePart],
      tool_calls: [earlierCall],
    }
    const earlierTool = toolResult('old', 'wrote old')
    const latest: OaiMessage = {
      role: 'assistant',
      content: latestText,
      tool_calls: [{ id: 'new', type: 'function', function: { name: 'ax', arguments: '{"script":"pwd"}' } }],
    }
    const toolBody = `${'A'.repeat(4_000)}${'q'.repeat(4_000)}${'B'.repeat(4_000)}`
    const latestTool = toolResult('new', toolBody)
    const userBody = `${'C'.repeat(4_000)}${'r'.repeat(4_000)}${'D'.repeat(4_000)}`
    const user: OaiMessage = { role: 'user', content: userBody }
    const transcript = [earlier, earlierTool, latest, latestTool, user]
    const snapshot = structuredClone(transcript)
    const payload = overflowFitted(transcript, 1_000_000)
    expect(transcript).toEqual(snapshot)
    const sentEarlier = payload.find((message) => message.tool_calls?.some((call) => call.id === 'old'))
    expect(sentEarlier?.content).toEqual([
      { type: 'text', text: earlierAssistantTextExcerpt(earlierText) },
      imagePart,
    ])
    expect(Array.isArray(sentEarlier?.content) ? sentEarlier.content[1] : null).toBe(imagePart)
    expect(sentEarlier?.tool_calls?.[0]?.function.arguments).toBe(toolCallArgsExcerpt(args))
    expect(sentEarlier?.tool_calls?.[0]).toMatchObject({ id: 'old', type: 'function', function: { name: 'write' } })
    expect(payload).toContain(latest)
    expect(latest.content).toBe(latestText)
    expect(payload.find((message) => message.tool_call_id === 'new')?.content).toBe(overflowExcerpt(toolBody))
    expect(payload.at(-1)?.content).toBe(userTextExcerpt(userBody))
    expect(assistantTextNotices(payload)).toEqual([EARLIER_ASSISTANT_EXCERPT_NOTICE])
    expect(userTextNotices(payload)).toEqual([USER_EXCERPT_NOTICE])
    expect(argumentNotices(payload)).toEqual([EARLIER_TOOL_CALL_ARGS_NOTICE])
    expect(payload[1]).toMatchObject({ role: 'system', content: LATEST_TRUNCATION_NOTICE })
    expect(payload[2]).toMatchObject({ role: 'system', content: USER_EXCERPT_NOTICE })
    expect(payload[3]).toMatchObject({ role: 'system', content: EARLIER_TOOL_CALL_ARGS_NOTICE })
    expect(payload[4]).toMatchObject({ role: 'system', content: EARLIER_ASSISTANT_EXCERPT_NOTICE })
    expect(messageLabel(payload[4] ?? { role: 'system', content: '' })).toBe('助手节选')
    expect(String(payload[4]?.content)).not.toContain('ASSISTBODY')
    expect(String(payload[4]?.content)).not.toContain(latestText.slice(0, 40))
    expect(String(payload[4]?.content)).not.toContain('base64')
    expect(String(payload[4]?.content)).not.toContain('data:image')
    expect(String(payload[4]?.content)).not.toContain('Tool results')
    expect(String(payload[4]?.content)).not.toContain('tool-call arguments')
    expect(String(payload[4]?.content)).not.toContain('user message')
    expect(String(payload[4]?.content)).not.toContain('ARGSECRET')
    expect(String(payload[5]?.content)).toBe(toolRoundNotice())
    expect(JSON.stringify(payload)).toContain(picture)
    expect(JSON.stringify(transcript)).not.toContain(EARLIER_ASSISTANT_EXCERPT_NOTICE)
    expect(JSON.stringify(transcript)).not.toContain('# +')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(overflowPromptBudget(1_000_000))
  })
})

describe('budget notice on the request', () => {
  const pending = pendingTranscript([{ role: 'user', content: '先看测试' }], '现在', [], 'test')

  it('adds nothing when both caps are inactive', () => {
    const plain = fittedPayload(pending, 'default', 32_768)
    expect(fittedPayload(pending, 'default', 32_768, null, null)).toEqual(plain)
    expect(fittedPayload(pending, 'default', 32_768, null, { maxRequests: 0, maxSessionTokens: 0, requestsSent: 3, sessionTokens: 90 })).toEqual(plain)
    expect(fittedPayload(pending, 'default', 32_768, null, { maxRequests: Number.NaN, maxSessionTokens: -2 })).toEqual(plain)
    expect(JSON.stringify(plain)).not.toContain(BUDGET_NOTICE_PREFIX)
    const preview = buildRequestPreview({
      transcript: [{ role: 'user', content: '先看测试' }],
      user: '现在',
      model: 'test',
      contextWindow: 32_768,
      maxRequests: 0,
      maxSessionTokens: 0,
      requestsSent: 0,
      sessionTokens: 40,
    })
    expect(preview.kept.some((line) => line.label === '预算')).toBe(false)
    expect(preview.estimatedTokens).toBe(estimateMessages(plain))
  })

  it('rebuilds the notice for this request and counts it in the estimate', () => {
    const source = pending.map((message) => ({ ...message }))
    const payload = fittedPayload(pending, 'default', 32_768, null, {
      maxRequests: 5,
      maxSessionTokens: 80_000,
      requestsSent: 2,
      sessionTokens: 1_200,
    })
    expect(source).toEqual(pending)
    expect(JSON.stringify(pending)).not.toContain(BUDGET_NOTICE_PREFIX)
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(String(payload[1]?.content)).toBe(toolRoundNotice())
    const notice = String(payload[2]?.content)
    expect(notice.startsWith(`${BUDGET_NOTICE_PREFIX}: `)).toBe(true)
    expect(notice).toContain('This is request 3 of 5, so 2 further completions may follow.')
    const estimate = estimateMessages(payload)
    expect(notice).toContain(`This prompt is about ${formatTokens(estimate)} (estimate, including this notice).`)
    expect(notice).toContain(`Session tokens already used are about ${formatTokens(1_200)} (estimate).`)
    expect(notice).toContain(`The cap is ${formatTokens(80_000)}.`)
    expect(notice).toContain(`About ${formatTokens(80_000 - 1_200 - estimate)} tokens remain`)
    expect(80_000 - 1_200 - estimate).toBeGreaterThan(MEANINGFUL_FOLLOW_UP_TOKENS)
    expect(notice).not.toContain('Finish in this reply')
    const preview = buildRequestPreview({
      transcript: [{ role: 'user', content: '先看测试' }],
      user: '现在',
      model: 'test',
      contextWindow: 32_768,
      maxRequests: 5,
      maxSessionTokens: 80_000,
      requestsSent: 2,
      sessionTokens: 1_200,
    })
    expect(preview.kept[1]).toMatchObject({ role: 'system', label: '轮次' })
    expect(preview.kept[2]).toMatchObject({ role: 'system', label: '预算' })
    expect(preview.estimatedTokens).toBe(estimate)
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(preview.estimatedTokens).toBeGreaterThan(estimateMessages(fittedPayload(pending, 'default', 32_768)))
  })

  it('wraps up when this request is last or the token remainder cannot fund another follow-up', () => {
    const last = fittedPayload(pending, 'default', 32_768, null, { maxRequests: 1, requestsSent: 0, sessionTokens: 0 })
    const lastText = String(last[2]?.content)
    expect(lastText).toContain('This is request 1 of 1, so no further completions may follow.')
    expect(lastText).toContain('This is the last allowed request.')
    expect(lastText).toContain('Finish in this reply and do not start tool work you cannot finish.')
    expect(lastText).not.toContain('too small')

    const cap = 200_000
    const probe = fittedPayload(pending, 'default', 32_768, null, { maxSessionTokens: cap, sessionTokens: 0, requestsSent: 0 })
    const sessionTokens = cap - estimateMessages(probe) - 200
    const tight = fittedPayload(pending, 'default', 32_768, null, { maxSessionTokens: cap, sessionTokens, requestsSent: 0 })
    const remain = cap - sessionTokens - estimateMessages(tight)
    expect(remain).toBeGreaterThan(0)
    expect(remain).toBeLessThan(MEANINGFUL_FOLLOW_UP_TOKENS)
    const tightText = String(tight[2]?.content)
    expect(tightText).toContain(`About ${formatTokens(remain)} tokens remain for this completion and later prompts (estimate).`)
    expect(tightText).toContain('too small for another meaningful follow-up after this completion')
    expect(tightText).toContain('do not start tool work you cannot finish.')
    expect(tightText).not.toContain('request')
  })

  it('sits with the omission and verification notices and still fits the prompt budget', () => {
    const contextWindow = 4096
    const verification = evidence('npm test', 0, { fresh: true })
    const transcript: OaiMessage[] = [
      { role: 'user', content: '旧'.repeat(8000) },
      { role: 'assistant', content: '以前' },
    ]
    const payload = fittedPayload(transcript, 'default', contextWindow, verification, {
      maxRequests: 4,
      maxSessionTokens: 50_000,
      requestsSent: 1,
      sessionTokens: 100,
    })
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(String(payload[1]?.content)).toContain('Earlier conversation was omitted to fit the context window')
    expect(String(payload[2]?.content)).toContain('Current verification evidence')
    expect(String(payload[3]?.content)).toBe(toolRoundNotice())
    expect(String(payload[4]?.content)).toContain('This is request 2 of 4, so 2 further completions may follow.')
    expect(String(payload[4]?.content)).toContain(`This prompt is about ${formatTokens(estimateMessages(payload))} (estimate, including this notice).`)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(contextWindow))
    expect(JSON.stringify(transcript)).not.toContain(BUDGET_NOTICE_PREFIX)
    const preview = buildRequestPreview({
      transcript: transcript.slice(0, -1),
      user: '以前',
      model: 'test',
      contextWindow,
      verification,
      maxRequests: 4,
      maxSessionTokens: 50_000,
      requestsSent: 1,
      sessionTokens: 100,
    })
    expect(preview.kept.slice(0, 5).map((line) => line.label)).toEqual(['系统提示', '上下文说明', '验证证据', '轮次', '预算'])
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
  })
})

describe('tool-round notice on the request', () => {
  const pending = pendingTranscript([{ role: 'user', content: '先看测试' }], '现在', [], 'test')

  it('names the round and how many may follow, and wraps up on the last round', () => {
    expect(toolRoundNotice()).toBe(
      `${TOOL_ROUND_NOTICE_PREFIX}: This is tool round 1 of ${MAX_ROUNDS}, so ${MAX_ROUNDS - 1} further tool rounds may follow.`,
    )
    expect(toolRoundNotice({ round: 0, maxRounds: MAX_ROUNDS })).toBe(toolRoundNotice())
    expect(toolRoundNotice({ round: 10 })).toBe(
      `${TOOL_ROUND_NOTICE_PREFIX}: This is tool round 11 of ${MAX_ROUNDS}, so 1 further tool round may follow.`,
    )
    const last = toolRoundNotice({ round: MAX_ROUNDS - 1 })
    expect(last).toBe(
      `${TOOL_ROUND_NOTICE_PREFIX}: This is tool round ${MAX_ROUNDS} of ${MAX_ROUNDS}, so no further tool rounds may follow. This is the last tool round in this stretch. Finish in this reply and do not start tool work you cannot finish. Leave the workspace consistent. The user can continue the turn if needed.`,
    )
    expect(last).not.toContain('secret')
    expect(last).not.toContain('pwd')

    const first = fittedPayload(pending, 'default', 32_768)
    const later = fittedPayload(pending, 'default', 32_768, null, null, { round: 4 })
    const finalRound = fittedPayload(pending, 'default', 32_768, null, null, { round: MAX_ROUNDS - 1 })
    expect(String(first[1]?.content)).toBe(toolRoundNotice())
    expect(String(later[1]?.content)).toBe(toolRoundNotice({ round: 4 }))
    expect(String(finalRound[1]?.content)).toBe(last)
    expect(JSON.stringify(pending)).not.toContain(TOOL_ROUND_NOTICE_PREFIX)
  })

  it('labels the notice 轮次 and counts it in the preview', () => {
    const preview = buildRequestPreview({
      transcript: [{ role: 'user', content: '先看测试' }],
      user: '现在',
      model: 'test',
      contextWindow: 32_768,
    })
    const resumed = buildRequestPreview({
      transcript: [{ role: 'user', content: '先看测试' }],
      user: '现在',
      model: 'test',
      contextWindow: 32_768,
      toolRound: 4,
    })
    const last = buildRequestPreview({
      transcript: [{ role: 'user', content: '先看测试' }],
      user: '现在',
      model: 'test',
      contextWindow: 32_768,
      toolRound: MAX_ROUNDS - 1,
    })
    const roundLine = preview.kept.find((line) => line.label === '轮次')
    expect(preview.kept[0]?.label).toBe('系统提示')
    expect(roundLine?.role).toBe('system')
    expect(roundLine?.label).not.toBe('预算')
    expect(roundLine?.label).not.toBe('验证证据')
    expect(roundLine?.tokens).toBe(estimateMessages([{ role: 'system', content: toolRoundNotice() }]))
    expect(preview.estimatedTokens).toBe(estimateMessages(fittedPayload(pending, 'default', 32_768)))
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(resumed.kept.find((line) => line.label === '轮次')?.tokens).toBe(
      estimateMessages([{ role: 'system', content: toolRoundNotice({ round: 4 }) }]),
    )
    expect(last.estimatedTokens).toBeGreaterThan(preview.estimatedTokens)
    expect(last.kept.find((line) => line.label === '轮次')?.tokens).toBe(
      estimateMessages([{ role: 'system', content: toolRoundNotice({ round: MAX_ROUNDS - 1 }) }]),
    )
  })

  it('sits with omission, truncation, verification, and budget notices and still fits', () => {
    const marker = 'fresh-marker-not-in-the-notice'
    const transcript: OaiMessage[] = [
      { role: 'user', content: '旧'.repeat(20_000) },
      toolCall('old', 'cat old.log'),
      toolResult('old', toolText(20_000)),
      toolCall('new', 'pwd'),
      toolResult('new', marker),
      { role: 'user', content: '现在' },
    ]
    const verification = evidence('npm test', 0, { fresh: true })
    const contextWindow = 8192
    const payload = fittedPayload(transcript, 'default', contextWindow, verification, {
      maxRequests: 4,
      requestsSent: 1,
      sessionTokens: 100,
    }, { round: 2 })
    const systems = payload.filter((message) => message.role === 'system').map((message) => String(message.content))
    const line = (prefix: string) => systems.find((item) => item.startsWith(prefix)) ?? ''
    expect(line('Earlier conversation was omitted')).toContain('omitted')
    expect(line('Older tool results were truncated')).toContain('truncated')
    expect(line('Current verification evidence')).toContain('npm test')
    expect(line(TOOL_ROUND_NOTICE_PREFIX)).toBe(toolRoundNotice({ round: 2 }))
    expect(line(BUDGET_NOTICE_PREFIX)).toContain('This is request 2 of 4, so 2 further completions may follow.')
    expect(line(TOOL_ROUND_NOTICE_PREFIX)).not.toContain(marker)
    expect(line(TOOL_ROUND_NOTICE_PREFIX)).not.toContain('npm test')
    expect(line(TOOL_ROUND_NOTICE_PREFIX)).not.toContain('secret-output')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(contextWindow))
    expect(JSON.stringify(transcript)).not.toContain(TOOL_ROUND_NOTICE_PREFIX)
    const labels = buildRequestPreview({
      transcript: transcript.slice(0, -1),
      user: '现在',
      model: 'test',
      contextWindow,
      verification,
      maxRequests: 4,
      requestsSent: 1,
      sessionTokens: 100,
      toolRound: 2,
    })
    expect(labels.estimatedTokens).toBe(estimateMessages(payload))
    const names = labels.kept.map((item) => item.label)
    for (const name of ['上下文说明', '工具节选', '验证证据', '轮次', '预算']) {
      expect(names).toContain(name)
    }
    expect(names.indexOf('轮次')).toBeGreaterThan(names.indexOf('验证证据'))
    expect(names.indexOf('预算')).toBeGreaterThan(names.indexOf('轮次'))
    expect(names.indexOf('轮次')).not.toBe(names.indexOf('系统提示'))
  })

  it('digests omitted tasks and paths, and leaves file contents, secrets, and the transcript alone', () => {
    const fileSecret = 'FILE_NOTE_SECRET'
    const selSecret = 'SEL_BODY_SECRET'
    const toolSecret = 'TOOL_BODY_SECRET'
    const rpSecret = 'RP_BODY_SECRET'
    const psCommand = 'PLAIN_PS_COMMAND'
    const pattern = 'needle-pattern'
    const key = 'sk-digestsecretvalue'
    const picture = `data:image/png;base64,${'B'.repeat(80)}`
    const noted = userContent(`fix the parser and do not print ${key} ${'N'.repeat(30_000)}`, [
      `file src/note.ts\nconst ${fileSecret} = 1\n\nstill ${fileSecret}`,
      `file src/lines.ts 1:1,3:3/3\n1|${fileSecret}\n# +1\n3|tail`,
      `sel src/sel.ts:3-4\ntoken = "${selSecret}"\n\nmore ${selSecret}`,
    ])
    const plain = `crop the icon ${picture} @src/badge.ts ${'x'.repeat(30_000)}`
    const script = [
      'cd ..',
      'cat src/read.ts',
      `rg ${pattern} src/search.ts`,
      'rp src/edit.ts',
      `const ${rpSecret} = 1`,
      '~',
      'const next = 2',
      '.',
      `ps echo ${psCommand}`,
    ].join('\n')
    const unclosed = [
      'rp src/open.ts',
      `const ${rpSecret} = 9`,
      '~',
      'const next = 8',
    ].join('\n')
    const assistant = `Edited src\\win.ts.\nconst ${fileSecret} = 99\nSee github.com/NIKO261/Super-Agent.`
    const toolBody = `@ src/from-tool.ts 1:2/9\n1|${toolSecret}\n2|${'T'.repeat(40_000)}`
    const newest = '现在看 src/kept.ts'
    const transcript: OaiMessage[] = [
      { role: 'user', content: noted },
      { role: 'user', content: plain },
      {
        role: 'assistant',
        content: assistant,
        tool_calls: [
          { id: 'a', type: 'function', function: { name: 'ax', arguments: JSON.stringify({ script }) } },
          { id: 'b', type: 'function', function: { name: 'ax', arguments: JSON.stringify({ script: unclosed }) } },
        ],
      },
      { role: 'tool', tool_call_id: 'a', content: toolBody },
      { role: 'user', content: newest },
    ]
    const snapshot = structuredClone(transcript)
    const contextWindow = 8192
    const verification = evidence('npm test', 0, { fresh: true })
    const unsaved = ['src/dirty.ts']
    const payload = fittedPayload(transcript, 'default', contextWindow, verification, {
      maxRequests: 4,
      maxSessionTokens: 80_000,
      requestsSent: 1,
      sessionTokens: 100,
    }, { round: 2 }, unsaved)
    expect(transcript).toEqual(snapshot)
    expect(JSON.stringify(transcript)).not.toContain('Omitted prefix')
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(payload.at(-1)?.content).toBe(newest)
    const notice = String(payload[1]?.content)
    expect(notice.startsWith('Earlier conversation was omitted to fit the context window')).toBe(true)
    expect(notice).toContain('Omitted prefix, rebuilt for this request only.')
    expect(notice).toContain('user: fix the parser and do not print [secret]')
    expect(notice).toContain('user: crop the icon [data] @src/badge.ts')
    for (const path of ['src/note.ts', 'src/lines.ts', 'src/sel.ts', 'src/badge.ts', 'src/win.ts', 'src/read.ts', 'src/search.ts', 'src/edit.ts', 'src/open.ts', 'src/from-tool.ts']) {
      expect(notice).toContain(path)
    }
    expect(notice).not.toContain('# +')
    expect(notice).not.toContain('Some omitted items were left out of this digest.')
    for (const secret of [fileSecret, selSecret, toolSecret, rpSecret, psCommand, pattern, key, picture, 'base64', 'github.com/NIKO261/Super-Agent', 'src/kept.ts', 'src/dirty.ts', 'npm test', '现在看', '3|tail', 'still FILE']) {
      expect(notice).not.toContain(secret)
    }
    expect(notice).not.toContain('N'.repeat(OMISSION_TASK_CHARS))
    expect(notice).not.toContain('x'.repeat(OMISSION_TASK_CHARS))
    expect(notice).not.toContain('T'.repeat(80))
    const systems = payload.filter((message) => message.role === 'system').map((message) => String(message.content))
    expect(systems.some((item) => item.startsWith('Current verification evidence'))).toBe(true)
    expect(systems.some((item) => item.startsWith('Unsaved editor buffers'))).toBe(true)
    expect(systems.some((item) => item.startsWith(TOOL_ROUND_NOTICE_PREFIX))).toBe(true)
    expect(systems.some((item) => item.startsWith(BUDGET_NOTICE_PREFIX))).toBe(true)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(contextWindow))
    const preview = buildRequestPreview({
      transcript: transcript.slice(0, -1),
      user: newest,
      model: 'test',
      contextWindow,
      verification,
      maxRequests: 4,
      maxSessionTokens: 80_000,
      requestsSent: 1,
      sessionTokens: 100,
      toolRound: 2,
      unsavedPaths: unsaved,
    })
    expect(preview.droppedMessages).toBeGreaterThan(0)
    expect(preview.kept[1]).toMatchObject({ role: 'system', label: '上下文说明' })
    expect(preview.kept[1]?.tokens).toBe(estimateMessages([payload[1] ?? { role: 'system', content: '' }]))
    expect(preview.estimatedTokens).toBe(estimateMessages(payload))
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(JSON.stringify(preview)).not.toContain(fileSecret)
    expect(JSON.stringify(preview)).not.toContain('base64')
    expect(transcript).toEqual(snapshot)
  })

  it('keeps both paragraphs of an ask that follows a path-only note', () => {
    const content = userContent(`fix the duration\n\nthen add a test ${'y'.repeat(30_000)}`, ['file src/active.ts'])
    const payload = fittedPayload(
      [{ role: 'user', content }, { role: 'user', content: '现在' }],
      'default',
      8192,
    )
    const notice = String(payload[1]?.content)
    expect(notice).toContain('user: fix the duration then add a test')
    expect(notice).toContain('src/active.ts')
    expect(notice).not.toContain('y'.repeat(OMISSION_TASK_CHARS))
    expect(notice).not.toContain('现在')
    expect(payload.at(-1)?.content).toBe('现在')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(8192))
  })

  it('says when an omitted prefix has no user task or workspace path', () => {
    const blob = `data:image/png;base64,${'C'.repeat(200)}`
    const payload = fittedPayload([
      { role: 'user', content: blob },
      { role: 'assistant', content: `好${'。'.repeat(30_000)}` },
      { role: 'tool', tool_call_id: 'z', content: `ok ${'o'.repeat(30_000)}` },
      { role: 'user', content: '现在' },
    ], 'default', 8192)
    const notice = String(payload[1]?.content)
    expect(notice).toContain('No user task or workspace path was left to name.')
    expect(notice).not.toContain('base64')
    expect(notice).not.toContain('CCCC')
    expect(notice).not.toContain('# +')
    expect(notice).not.toContain('Some omitted items were left out of this digest.')
    expect(notice).not.toContain('现在')
    expect(payload.at(-1)?.content).toBe('现在')
  })

  it('keeps a head and a tail when the omission digest is long', () => {
    const count = OMISSION_DIGEST_ITEMS + 4
    const transcript: OaiMessage[] = []
    for (let index = 0; index < count; index += 1) {
      transcript.push({ role: 'user', content: `task-${String(index).padStart(2, '0')} ${'测'.repeat(30_000)}` })
    }
    transcript.push({ role: 'user', content: '现在' })
    const snapshot = structuredClone(transcript)
    const payload = fittedPayload(transcript, 'default', 32_768)
    expect(transcript).toEqual(snapshot)
    const notice = String(payload[1]?.content)
    const tailCount = Math.ceil(OMISSION_DIGEST_ITEMS / 2)
    const headCount = OMISSION_DIGEST_ITEMS - tailCount
    const hidden = count - OMISSION_DIGEST_ITEMS
    expect(notice).toContain(`${count} turns`)
    expect(notice).toContain(`${count} messages`)
    expect(notice).toContain(`# +${hidden}`)
    expect(notice).toContain('Some omitted items were left out of this digest.')
    for (let index = 0; index < headCount; index += 1) {
      expect(notice).toContain(`task-${String(index).padStart(2, '0')}`)
    }
    for (let index = count - tailCount; index < count; index += 1) {
      expect(notice).toContain(`task-${String(index).padStart(2, '0')}`)
    }
    for (let index = headCount; index < count - tailCount; index += 1) {
      expect(notice).not.toContain(`task-${String(index).padStart(2, '0')}`)
    }
    expect(notice).not.toContain('现在')
    expect(notice).not.toContain('测'.repeat(OMISSION_TASK_CHARS))
    expect(payload.at(-1)?.content).toBe('现在')
    expect(estimateMessages(payload)).toBeLessThanOrEqual(promptBudget(32_768))
    expect(JSON.stringify(transcript)).not.toContain('Omitted prefix')
  })
})

describe('mention excerpts', () => {
  it('inlines a short file unchanged, including CRLF and a file of exactly 80 lines', () => {
    expect(MENTION_INLINE_LINES).toBe(80)
    const crlf = 'one\r\ntwo\r\n'
    expect(splitLines(crlf)).toEqual(['one', 'two'])
    const notes = contextNotes({
      selection: { path: 's.js', startLine: 1, endLine: 2, text: 'keep\nme' },
      activePath: 'other.js',
      mentions: [
        { path: 'short.js', content: crlf },
        { path: 'gone.js', content: null },
      ],
    })
    expect(notes[0]).toBe('sel s.js:1-2\nkeep\nme')
    expect(notes[1]).toBe(`file short.js\n${crlf}`)
    expect(notes[1]).not.toContain('|')
    expect(notes[2]).toBe('missing gone.js')
    expect(notes.some((note) => note.startsWith('file other.js'))).toBe(false)
    expect(contextNotes({ selection: null, activePath: 'only.js', mentions: [] })).toEqual(['file only.js'])
    const eighty = fileOf(80)
    const exact = contextNotes({ selection: null, activePath: null, mentions: [{ path: 'fit.js', content: eighty }] })[0]
    expect(exact).toBe(`file fit.js\n${eighty}`)
    expect(exact).not.toContain('1|')
    const withNewline = `${eighty}\n`
    expect(splitLines(withNewline)).toHaveLength(80)
    expect(contextNotes({ selection: null, activePath: null, mentions: [{ path: 'fit.js', content: withNewline }] })[0])
      .toBe(`file fit.js\n${withNewline}`)
  })

  it('keeps a head and a tail of an 81-line file, with one line between them', () => {
    const content = fileOf(81)
    const note = contextNotes({ selection: null, activePath: null, mentions: [{ path: 'over.js', content }] })[0]
    expect(note).toBe(mentionExcerpt('over.js', 81, (line) => `L${line}`, 40, 42))
    expect(note).toContain('# +1')
    expect(note).not.toContain('\n41|')
  })

  it('keeps both ends of a 90-line file', () => {
    const content = fileOf(90)
    const note = contextNotes({ selection: null, activePath: null, mentions: [{ path: 'big.js', content }] })[0]
    expect(note).toBe(mentionExcerpt('big.js', 90, (line) => `L${line}`, 40, 51))
    expect(note).toContain('# +10')
    expect(note).not.toContain('\n41|')
    expect(note).not.toContain('\n50|')
    expect(splitLines(note).filter((line) => /^\d+\|/.test(line))).toHaveLength(80)
  })

  it('gives the extra kept line to the tail when the cap is odd', () => {
    const content = fileOf(9)
    expect(mentionFileNote('odd.js', content, 5)).toBe([
      'file odd.js 1:2,7:9/9',
      '1|L1',
      '2|L2',
      '# +4',
      '7|L7',
      '8|L8',
      '9|L9',
    ].join('\n'))
  })

  it('numbers lines the same way splitLines does, including a blank line and a trailing newline', () => {
    const lines = ['alpha', '', 'beta', ...Array.from({ length: 87 }, (_, index) => `L${index + 4}`)]
    expect(lines).toHaveLength(90)
    const content = `${lines.join('\n')}\n`
    expect(content.split('\n')).toHaveLength(91)
    expect(splitLines(content)).toEqual(lines)
    const note = contextNotes({ selection: null, activePath: null, mentions: [{ path: 'lines.js', content }] })[0]
    expect(note).toBe(mentionExcerpt('lines.js', 90, (line) => lines[line - 1] ?? '', 40, 51))
    expect(note).toContain('\n2|\n')
    expect(note).not.toContain('\n91|')
  })

  it('clips a long line the same way cat does', () => {
    const wide = 'w'.repeat(AX_LIMITS.line + 20)
    const clipped = `${'w'.repeat(AX_LIMITS.line)}…`
    expect(clipLine(wide)).toBe(clipped)
    const content = fileOf(90, (line) => (line === 1 || line === 90 ? wide : `L${line}`))
    const note = contextNotes({ selection: null, activePath: null, mentions: [{ path: 'wide.js', content }] })[0]
    expect(note).toBe(mentionExcerpt('wide.js', 90, (line) => (line === 1 || line === 90 ? clipped : `L${line}`), 40, 51))
    expect(note).not.toContain(wide)
    expect(note).not.toContain('w'.repeat(AX_LIMITS.line + 1))
  })

  it('counts a CRLF file with the same split as an LF file', () => {
    const lines = Array.from({ length: 90 }, (_, index) => `L${index + 1}`)
    const lf = `${lines.join('\n')}\n`
    const crlf = `${lines.join('\r\n')}\r\n`
    expect(splitLines(crlf)).toEqual(splitLines(lf))
    const note = (content: string) => contextNotes({
      selection: null,
      activePath: null,
      mentions: [{ path: 'a.js', content }],
    })[0]
    expect(note(crlf)).toBe(note(lf))
    expect(note(crlf)).toBe(mentionExcerpt('a.js', 90, (line) => `L${line}`, 40, 51))
    expect(note(crlf)).not.toContain('\r')
  })

  it('leaves a missing mention as missing path', () => {
    expect(contextNotes({
      selection: null,
      activePath: null,
      mentions: [{ path: 'gone.js', content: null }],
    })).toEqual(['missing gone.js'])
  })

  it('includes the excerpt in the request preview and the fitted payload', () => {
    const content = Array.from({ length: 90 }, (_, index) => `line-${index + 1}-marker`).join('\n')
    const notes = contextNotes({ selection: null, activePath: null, mentions: [{ path: 'big.js', content }] })
    const user = userContent('看这个', notes)
    const preview = buildRequestPreview({
      transcript: [],
      user,
      model: 'test',
      contextWindow: 32_768,
    })
    const pathOnly = buildRequestPreview({
      transcript: [],
      user: userContent('看这个', ['file big.js 90L']),
      model: 'test',
      contextWindow: 32_768,
    })
    expect(preview.estimatedTokens).toBeGreaterThan(pathOnly.estimatedTokens)
    const payload = fittedPayload(pendingTranscript([], user, [], 'test'), 'default', 32_768)
    expect(estimateMessages(payload)).toBe(preview.estimatedTokens)
    const body = JSON.stringify(payload)
    expect(body).toContain('file big.js 1:40,51:90/90')
    expect(body).toContain('# +10')
    expect(body).toContain('1|line-1-marker')
    expect(body).toContain('40|line-40-marker')
    expect(body).toContain('51|line-51-marker')
    expect(body).toContain('90|line-90-marker')
    expect(body).not.toContain('line-41-marker')
    expect(body).not.toContain('line-50-marker')
    expect(content).toBe(Array.from({ length: 90 }, (_, index) => `line-${index + 1}-marker`).join('\n'))
  })

  it('does not tell the model that a pytest loop from addopts passed', () => {
    const state = recordExec(emptyVerification(), {
      command: 'pytest',
      code: 0,
      output: '3 passed',
      pytestSources: { configAddopts: '--looponfail' },
    })
    const notice = noticeOf(state)
    expect(notice).toContain('the command "pytest" exited 0')
    expect(notice).toContain('This is not a test command and is not test evidence.')
    expect(notice).not.toContain('test command "pytest" passed')
    expect(notice).not.toContain('--looponfail')
    expect(notice).not.toContain('configAddopts')

    const beside = noticeOf({
      editEpoch: 1,
      lastTest: {
        command: 'npm test',
        code: 0,
        outputExcerpt: 'ok',
        at: 1,
        disposition: 'ran',
        fresh: true,
      },
      lastCommand: {
        command: 'pytest',
        code: 1,
        outputExcerpt: 'stopped',
        at: 4,
        disposition: 'ran',
        fresh: true,
        pytestSources: { configAddopts: '--looponfail' },
      },
    })
    expect(beside).toContain('the test command "npm test" passed with exit 0')
    expect(beside).toContain('The command "pytest" exited 1. This is not a test command and is not test evidence.')
    expect(beside).not.toContain('the test command "pytest"')
    expect(beside).not.toContain('--looponfail')
  })
})

function userCosting(tokens: number): OaiMessage {
  return { role: 'user', content: 'a'.repeat((tokens - 4) * 4) }
}

const LEAK = 'LEAK data:image/png;base64,AAAA secret-output'

function noticeFailureLog(middle: string): string {
  const row = (index: number) => `row-${index}-${'x'.repeat(28)}`
  const head = Array.from({ length: 8 }, (_, index) => row(index)).join('\n')
  const before = ['gap-before-a', 'gap-before-b', 'ONLY-IN-THE-MIDDLE', 'gap-before-c', 'gap-before-d'].join('\n')
  const tail = Array.from({ length: 8 }, (_, index) => row(100 + index)).join('\n')
  return `${head}\n${before}\n${middle}\n${tail}`
}

function evidence(
  command: string,
  code: number,
  options: {
    fresh?: boolean
    disposition?: CommandDisposition
    testCommand?: string
    testCode?: number
    outputExcerpt?: string
    commandExcerpt?: string
    commandAt?: number
    testAt?: number
    stalePaths?: readonly string[]
    /** Freshness of the command slot. Independent of the test's `fresh`. Missing means current. */
    commandFresh?: boolean
    commandStalePaths?: readonly string[]
  } = {},
): VerificationState {
  const disposition = options.disposition ?? 'ran'
  const outputExcerpt = options.outputExcerpt ?? LEAK
  const lastCommand: CommandEvidence = {
    command,
    code,
    outputExcerpt: options.commandExcerpt ?? outputExcerpt,
    at: options.commandAt ?? 5,
    disposition,
  }
  if (options.commandFresh != null) lastCommand.fresh = options.commandFresh
  if (options.commandStalePaths) lastCommand.stalePaths = options.commandStalePaths
  else if (options.commandFresh === false) lastCommand.stalePaths = []
  if (options.fresh == null && options.testCommand == null) return { editEpoch: 1, lastCommand, lastTest: null }
  const testCommand = options.testCommand ?? command
  const testCode = options.testCode ?? code
  return {
    editEpoch: 1,
    lastCommand,
    lastTest: {
      command: testCommand,
      code: testCode,
      outputExcerpt,
      at: options.testAt ?? 5,
      disposition: 'ran',
      fresh: options.fresh !== false,
      ...(options.stalePaths ? { stalePaths: options.stalePaths } : {}),
    },
  }
}

function noticeOf(state: VerificationState): string {
  const payload = fittedPayload([{ role: 'user', content: '现在' }], 'default', 32_768, state)
  expect(payload[0]?.content).toBe(systemPrompt())
  expect(payload[1]?.role).toBe('system')
  return String(payload[1]?.content)
}

const TRUNCATION_NOTICE = 'Older tool results were truncated to fit the context window. They are incomplete. Do not treat them as the full output. Re-run the tool if you need the missing part.'

const LATEST_TRUNCATION_NOTICE = 'Tool results were truncated to fit the context window. They are incomplete. Do not treat them as the full output. Re-run the tool if you need the missing part.'

const USER_EXCERPT_NOTICE = 'The latest user message was excerpted to fit the context window. It is incomplete. Do not treat it as the full text.'

const EARLIER_USER_EXCERPT_NOTICE = 'Earlier user messages were excerpted to fit the context window. They are incomplete. Do not treat them as the full text.'

const EARLIER_ASSISTANT_EXCERPT_NOTICE = 'Earlier assistant messages were excerpted to fit the context window. They are incomplete. Do not treat them as the full text.'

const BOTH_USER_EXCERPT_NOTICE = 'User messages were excerpted to fit the context window. They are incomplete. Do not treat them as the full text.'

const TOOL_CALL_ARGS_NOTICE = 'The latest tool-call arguments were excerpted to fit the context window. They are incomplete. Do not treat them as the full arguments. Re-read the file or re-run the tool if you need the missing part.'

const EARLIER_TOOL_CALL_ARGS_NOTICE = 'Earlier tool-call arguments were excerpted to fit the context window. They are incomplete. Do not treat them as the full arguments. Re-read the file or re-run the tool if you need the missing part.'

const BOTH_TOOL_CALL_ARGS_NOTICE = 'Tool-call arguments were excerpted to fit the context window. They are incomplete. Do not treat them as the full arguments. Re-read the file or re-run the tool if you need the missing part.'

function assistantTextNotices(payload: readonly OaiMessage[]): string[] {
  return payload
    .filter((message) => message.role === 'system' && String(message.content).startsWith('Earlier assistant messages were excerpted'))
    .map((message) => String(message.content))
}

function userTextNotices(payload: readonly OaiMessage[]): string[] {
  return payload
    .filter((message) => message.role === 'system' && /user messages? (?:was|were) excerpted/i.test(String(message.content)))
    .map((message) => String(message.content))
}

function argumentNotices(payload: readonly OaiMessage[]): string[] {
  return payload
    .filter((message) => message.role === 'system' && String(message.content).includes('arguments were excerpted'))
    .map((message) => String(message.content))
}

function contextWindowCovering(minBudget: number): number {
  let contextWindow = Math.max(1_280, Math.ceil(minBudget / 0.8))
  while (promptBudget(contextWindow) < minBudget) contextWindow += 1
  return contextWindow
}

function contextWindowCoveringOverflow(minBudget: number): number {
  let contextWindow = Math.max(1_280, Math.ceil(minBudget / 0.55))
  while (overflowPromptBudget(contextWindow) < minBudget) contextWindow += 1
  return contextWindow
}

function overflowFitted(transcript: readonly OaiMessage[], contextWindow: number): OaiMessage[] {
  return fittedPayload(transcript, 'default', contextWindow, null, null, null, null, overflowPayloadFit(contextWindow))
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

function earlierUserTextExcerpt(text: string): string {
  const keep = OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS
  const headChars = Math.ceil(keep / 2)
  const tailChars = keep - headChars
  return `${text.slice(0, headChars)}\n# +${text.length - keep}\n${text.slice(text.length - tailChars)}`
}

function earlierAssistantTextExcerpt(text: string): string {
  const keep = OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS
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

/** Plain arguments with a secret in the omitted middle, long enough that the marker is a shorter excerpt. */
function toolCallArgsBlob(): string {
  const secret = `data:image/png;base64,${'M'.repeat(200)}ARGSECRET`
  return `${'H'.repeat(900)}${secret}${'T'.repeat(900)}`
}

function assistantCall(id: string, name: string, args: string, content: OaiMessage['content']): OaiMessage {
  return {
    role: 'assistant',
    content,
    tool_calls: [{ id, type: 'function', function: { name, arguments: args } }],
  }
}

/** A log just over the overflow cap whose failure clip is not a shorter excerpt. */
function logWhoseFailureExcerptIsNotShorter(keep = OVERFLOW_TOOL_RESULT_KEEP_CHARS): string {
  const phrase = ' ERROR: boom '
  for (let extra = 1; extra <= 80; extra += 1) {
    const total = keep + extra
    const left = Math.floor((total - phrase.length) / 2)
    const right = total - phrase.length - left
    if (left < 1 || right < 1) continue
    const text = `${'H'.repeat(left)}${phrase}${'T'.repeat(right)}`
    const failed = clipFailedWithin(text, keep)
    if (failed != null && failed.length >= text.length) return text
  }
  throw new Error('expected a failure excerpt that is not shorter than the log')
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

function toolCall(id: string, script: string): OaiMessage {
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name: 'ax', arguments: JSON.stringify({ script }) } }],
  }
}

function toolResult(id: string, content: OaiMessage['content']): OaiMessage {
  return { role: 'tool', tool_call_id: id, content }
}

function toolText(omitted: number): string {
  const headChars = Math.ceil(TOOL_RESULT_KEEP_CHARS / 2)
  const tailChars = TOOL_RESULT_KEEP_CHARS - headChars
  return `${'H'.repeat(headChars)}${'m'.repeat(omitted)}${'T'.repeat(tailChars)}`
}

function overKeep(label: string): string {
  return `${label}${'Z'.repeat(TOOL_RESULT_KEEP_CHARS)}`
}

function fileOf(count: number, text: (line: number) => string = (line) => `L${line}`): string {
  return Array.from({ length: count }, (_, index) => text(index + 1)).join('\n')
}

function mentionExcerpt(path: string, total: number, text: (line: number) => string, headEnd: number, tailStart: number): string {
  const span = (start: number, end: number) => {
    const lines: string[] = []
    for (let line = start; line <= end; line += 1) lines.push(`${line}|${text(line)}`)
    return lines.join('\n')
  }
  return [
    `file ${path} 1:${headEnd},${tailStart}:${total}/${total}`,
    span(1, headEnd),
    `# +${tailStart - headEnd - 1}`,
    span(tailStart, total),
  ].join('\n')
}

function expectedExcerpt(text: string): string {
  const headChars = Math.ceil(TOOL_RESULT_KEEP_CHARS / 2)
  const tailChars = TOOL_RESULT_KEEP_CHARS - headChars
  const omitted = text.length - TOOL_RESULT_KEEP_CHARS
  return `${text.slice(0, headChars)}\n# +${omitted}\n${text.slice(text.length - tailChars)}`
}

/** A long CRLF log whose failure lines sit in the character-split middle. */
function failedToolLog(): string {
  const lines = Array.from({ length: 80 }, (_, index) => `line ${index} ${'x'.repeat(80)}`)
  lines[0] = `ONLY-AT-START ${'x'.repeat(60)}`
  lines[28] = 'src/app.test.ts:12:1'
  lines[29] = 'suite > adds'
  lines[30] = 'AssertionError: expected true to be false'
  lines[40] = 'ONLY-IN-THE-MIDDLE'
  lines[48] = 'before later one'
  lines[49] = 'before later two'
  lines[50] = 'ERROR: later boom'
  lines[79] = `ONLY-AT-END ${'x'.repeat(60)}`
  return lines.join('\r\n')
}

/** Body slices match the normalized log, and each `# +N` is one omitted span. */
function expectOmissionAccounting(excerpt: string, source: string) {
  const normalized = source.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trimEnd()
  const rows = excerpt.split('\n')
  let cursor = 0
  let bodyChars = 0
  let index = 0
  let marks = 0
  while (index < rows.length) {
    const mark = /^# \+(\d+)$/.exec(rows[index] ?? '')
    if (mark) {
      const omitted = Number(mark[1])
      expect(omitted).toBeGreaterThan(0)
      cursor += omitted
      marks += 1
      index += 1
      continue
    }
    const start = index
    while (index < rows.length && !/^# \+(\d+)$/.test(rows[index] ?? '')) index += 1
    const span = rows.slice(start, index).join('\n')
    expect(span.length).toBeGreaterThan(0)
    expect(normalized.slice(cursor, cursor + span.length)).toBe(span)
    cursor += span.length
    bodyChars += span.length
  }
  expect(marks).toBeGreaterThan(0)
  expect(cursor).toBe(normalized.length)
  expect(bodyChars).toBeLessThanOrEqual(TOOL_RESULT_KEEP_CHARS)
  expect(excerpt.length).toBeGreaterThan(bodyChars)
}
