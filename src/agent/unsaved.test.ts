import { describe, expect, it } from 'vitest'
import type { VerificationState } from '../model/verification'
import { dirtyPaths } from '../workspace/project'
import { BUDGET_NOTICE_PREFIX } from './budget'
import type { OaiMessage } from './openai'
import { buildRequestPreview, fittedPayload, messageLabel } from './preview'
import { systemPrompt } from './prompt'
import { TOOL_ROUND_NOTICE_PREFIX, toolRoundNotice } from './rounds'
import { UNSAVED_NOTICE_PREFIX, UNSAVED_PATH_LIMIT, unsavedNotice } from './unsaved'
import { estimateMessages, promptBudget } from './usage'

const SECRET = 'sk-live-SECRET draft text that must stay out of the notice'

describe('unsaved editor notice', () => {
  it('names the dirty paths and the confirmation rule, and lists nothing else', () => {
    const buffers = {
      'src/b.js': { content: SECRET, saved: 'disk' },
      'src/a.js': { content: 'same', saved: 'same' },
      'my file.js': { content: 'typed', saved: 'saved' },
    }
    const paths = dirtyPaths(buffers)
    expect(paths).toEqual(['my file.js', 'src/b.js'])
    const notice = unsavedNotice(paths)
    expect(notice).toBe([
      `${UNSAVED_NOTICE_PREFIX}:`,
      'my file.js',
      'src/b.js',
      'Do not assume these files match disk. A write, replace, copy-overwrite, or delete that would replace that unsaved text will ask the user first. A rejection leaves the disk and the unsaved buffer unchanged.',
    ].join('\n'))
    expect(notice?.startsWith(UNSAVED_NOTICE_PREFIX)).toBe(true)
    expect(notice).not.toContain(SECRET)
    expect(notice).not.toContain('sk-live')
    expect(notice).not.toContain('typed')
    expect(unsavedNotice(['src/b.js', 'my file.js'])).toBe(notice)
    expect(messageLabel({ role: 'system', content: notice ?? '' })).toBe('未保存')
  })

  it('omits the notice when every buffer is clean', () => {
    expect(unsavedNotice(null)).toBeNull()
    expect(unsavedNotice(undefined)).toBeNull()
    expect(unsavedNotice([])).toBeNull()
    const clean = dirtyPaths({
      'src/a.js': { content: 'same', saved: 'same' },
      'src/b.js': { content: '', saved: '' },
    })
    expect(clean).toEqual([])
    expect(unsavedNotice(clean)).toBeNull()
    const payload = fittedPayload([{ role: 'user', content: '现在' }], 'default', 32_768, null, null, null, clean)
    expect(JSON.stringify(payload)).not.toContain(UNSAVED_NOTICE_PREFIX)
  })

  it('keeps a short head and tail and says how many paths were left out', () => {
    expect(UNSAVED_PATH_LIMIT).toBe(12)
    const exact = Array.from({ length: UNSAVED_PATH_LIMIT }, (_, index) => `p${String(index).padStart(2, '0')}.js`)
    const exactNotice = unsavedNotice(exact) ?? ''
    expect(exactNotice).not.toContain('# +')
    expect(exactNotice).not.toContain('left out')
    expect(exactNotice.split('\n').slice(1, -1)).toEqual(exact)

    const many = Array.from({ length: 20 }, (_, index) => `p${String(index).padStart(2, '0')}.js`)
    const hidden = many.length - UNSAVED_PATH_LIMIT
    const tail = Math.ceil(UNSAVED_PATH_LIMIT / 2)
    const head = UNSAVED_PATH_LIMIT - tail
    const notice = unsavedNotice(many) ?? ''
    const lines = notice.split('\n')
    expect(lines[0]).toBe(`${UNSAVED_NOTICE_PREFIX}:`)
    expect(lines.slice(1, 1 + head)).toEqual(many.slice(0, head))
    expect(lines[1 + head]).toBe(`# +${hidden}`)
    expect(lines.slice(2 + head, 2 + head + tail)).toEqual(many.slice(many.length - tail))
    expect(notice).toContain('The # +N line counts unsaved paths left out of this list.')
    expect(notice).toContain('copy-overwrite')
    expect(notice).toContain('Do not assume these files match disk.')
    for (const path of many.slice(head, many.length - tail)) expect(notice).not.toContain(path)
    expect(notice).not.toContain(SECRET)

    const huge = Array.from({ length: 200 }, (_, index) => `dir/file-${String(index).padStart(3, '0')}.js`)
    const capped = unsavedNotice(huge) ?? ''
    expect(capped).toContain('# +188')
    expect(capped).toContain('dir/file-000.js')
    expect(capped).toContain('dir/file-199.js')
    expect(capped).not.toContain('dir/file-100.js')
    expect(capped.length).toBeLessThan(huge.join('\n').length / 4)
  })
})

describe('unsaved notice on the fitted request', () => {
  const pending = [{ role: 'user' as const, content: '先看测试' }]

  it('counts the notice in the preview and leaves it out when the list is empty', () => {
    const paths = ['src/a.js']
    const payload = fittedPayload(pending, 'default', 32_768, null, null, null, paths)
    expect(payload[0]?.content).toBe(systemPrompt())
    expect(String(payload[1]?.content)).toBe(unsavedNotice(paths))
    expect(String(payload[2]?.content)).toBe(toolRoundNotice())
    expect(JSON.stringify(pending)).not.toContain(UNSAVED_NOTICE_PREFIX)
    const preview = buildRequestPreview({
      transcript: [],
      user: '先看测试',
      model: 'test',
      contextWindow: 32_768,
      unsavedPaths: paths,
    })
    const bare = buildRequestPreview({
      transcript: [],
      user: '先看测试',
      model: 'test',
      contextWindow: 32_768,
    })
    expect(preview.kept.map((line) => line.label)).toEqual(['系统提示', '未保存', '轮次', '先看测试'])
    expect(preview.kept[1]?.tokens).toBe(estimateMessages([{ role: 'system', content: unsavedNotice(paths) ?? '' }]))
    expect(preview.estimatedTokens).toBe(estimateMessages(payload))
    expect(preview.estimatedTokens).toBe(preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(preview.estimatedTokens).toBeGreaterThan(bare.estimatedTokens)
    expect(bare.kept.some((line) => line.label === '未保存')).toBe(false)
    expect(JSON.stringify(preview)).not.toContain(SECRET)
  })

  it('reserves the notice and can sit beside the other request notices', () => {
    const contextWindow = 32_768
    const budget = promptBudget(contextWindow)
    const paths = ['src/a.js', 'src/b.js']
    const probe = fittedPayload([], 'default', contextWindow, null, null, null, paths)
    const unsaved = probe.find((message) => String(message.content).startsWith(UNSAVED_NOTICE_PREFIX))
    expect(unsaved?.role).toBe('system')
    const unsavedCost = estimateMessages([unsaved ?? { role: 'system', content: '' }])
    const systemCost = estimateMessages([{ role: 'system', content: systemPrompt() }])
    const roundsCost = estimateMessages([{ role: 'system', content: toolRoundNotice() }])
    const newest: OaiMessage = { role: 'user', content: '现在' }
    const oldCost = budget - systemCost - roundsCost - estimateMessages([newest])
    expect(oldCost).toBeGreaterThan(unsavedCost)
    const old: OaiMessage = { role: 'user', content: 'a'.repeat((oldCost - 4) * 4) }
    const bare = fittedPayload([old, newest], 'default', contextWindow)
    expect(bare.some((message) => message.content === old.content)).toBe(true)
    const payload = fittedPayload([old, newest], 'default', contextWindow, null, null, null, paths)
    expect(String(payload[1]?.content)).toContain('Earlier conversation was omitted to fit the context window')
    expect(String(payload[2]?.content)).toBe(unsavedNotice(paths))
    expect(String(payload[2]?.content)).not.toContain(old.content.slice(0, 40))
    expect(payload.at(-1)).toEqual(newest)
    expect(payload.some((message) => message.content === old.content)).toBe(false)
    expect(estimateMessages(payload)).toBeLessThanOrEqual(budget)

    const marker = 'fresh-marker-not-in-the-notice'
    const oldTool = `${'H'.repeat(4_000)}${SECRET}${'m'.repeat(8_000)}${'T'.repeat(4_000)}`
    const transcript: OaiMessage[] = [
      { role: 'user', content: '旧'.repeat(20_000) },
      toolCall('old', 'cat old.log'),
      { role: 'tool', tool_call_id: 'old', content: oldTool },
      toolCall('new', 'pwd'),
      { role: 'tool', tool_call_id: 'new', content: marker },
      { role: 'user', content: '现在' },
    ]
    const verification = evidence()
    const tight = 8192
    const fitted = fittedPayload(transcript, 'default', tight, verification, {
      maxRequests: 4,
      maxSessionTokens: 80_000,
      requestsSent: 1,
      sessionTokens: 100,
    }, { round: 2 }, paths)
    const systems = fitted.filter((message) => message.role === 'system').map((message) => String(message.content))
    const line = (prefix: string) => systems.find((item) => item.startsWith(prefix)) ?? ''
    expect(line('Earlier conversation was omitted')).toContain('omitted')
    expect(line('Older tool results were truncated')).toContain('truncated')
    expect(line('Current verification evidence')).toContain('npm test')
    expect(line(UNSAVED_NOTICE_PREFIX)).toBe(unsavedNotice(paths))
    expect(line(TOOL_ROUND_NOTICE_PREFIX)).toBe(toolRoundNotice({ round: 2 }))
    expect(line(BUDGET_NOTICE_PREFIX)).toContain('This is request 2 of 4')
    expect(line(BUDGET_NOTICE_PREFIX)).toContain(`This prompt is about`)
    expect(line(UNSAVED_NOTICE_PREFIX)).not.toContain(marker)
    expect(line(UNSAVED_NOTICE_PREFIX)).not.toContain(SECRET)
    expect(line(UNSAVED_NOTICE_PREFIX)).not.toContain('npm test')
    expect(estimateMessages(fitted)).toBeLessThanOrEqual(promptBudget(tight))
    expect(JSON.stringify(transcript)).not.toContain(UNSAVED_NOTICE_PREFIX)
    const labels = buildRequestPreview({
      transcript: transcript.slice(0, -1),
      user: '现在',
      model: 'test',
      contextWindow: tight,
      verification,
      maxRequests: 4,
      maxSessionTokens: 80_000,
      requestsSent: 1,
      sessionTokens: 100,
      toolRound: 2,
      unsavedPaths: paths,
    })
    expect(labels.estimatedTokens).toBe(estimateMessages(fitted))
    const names = labels.kept.map((item) => item.label)
    for (const name of ['上下文说明', '工具节选', '验证证据', '未保存', '轮次', '预算']) {
      expect(names).toContain(name)
    }
    expect(names.indexOf('未保存')).toBeGreaterThan(names.indexOf('验证证据'))
    expect(names.indexOf('轮次')).toBeGreaterThan(names.indexOf('未保存'))
    expect(names.indexOf('预算')).toBeGreaterThan(names.indexOf('轮次'))
    expect(labels.estimatedTokens).toBe(labels.kept.reduce((sum, item) => sum + item.tokens, 0))
  })
})

function toolCall(id: string, script: string): OaiMessage {
  return {
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name: 'ax', arguments: JSON.stringify({ script }) } }],
  }
}

function evidence(): VerificationState {
  return {
    editEpoch: 1,
    lastCommand: { command: 'npm test', code: 0, outputExcerpt: SECRET, at: 1, disposition: 'ran' },
    lastTest: { command: 'npm test', code: 0, outputExcerpt: SECRET, at: 1, disposition: 'ran', fresh: true },
  }
}
