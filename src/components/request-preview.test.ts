import { describe, expect, it } from 'vitest'
import { MAX_ROUNDS, toolRoundNotice } from '../agent/rounds'
import { fittedPayload, pendingTranscript } from '../agent/preview'
import { unsavedNotice } from '../agent/unsaved'
import { estimateMessages } from '../agent/usage'
import { composePreview } from './request-preview'

const image = `data:image/png;base64,${'B'.repeat(2000)}`

describe('compose preview', () => {
  it('previews the draft that would actually be sent', () => {
    const preview = composePreview({
      transcript: [{ role: 'user', content: '上一句' }, { role: 'assistant', content: '好' }],
      draft: '  修一下  ',
      images: [],
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
      frontend: false,
      selection: { path: 'src/a.js', startLine: 1, endLine: 1, text: 'const n = 1' },
      activePath: 'src/a.js',
      mentions: [{ path: 'src/b.js', content: 'file body' }],
    })
    expect(preview.kind).toBe('ready')
    if (preview.kind !== 'ready') return
    expect(preview.preview.droppedMessages).toBe(0)
    expect(preview.preview.kept.at(-1)?.label).toContain('修一下')
    const bare = composePreview({
      transcript: [],
      draft: '修一下',
      images: [],
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
      frontend: false,
      selection: null,
      activePath: null,
      mentions: [],
    })
    expect(bare.kind).toBe('ready')
    if (bare.kind !== 'ready') return
    expect(preview.preview.estimatedTokens).toBeGreaterThan(bare.preview.estimatedTokens)
  })

  it('expands a slash command and stays local for help', () => {
    const explained = composePreview({
      transcript: [],
      draft: '/解释 这个函数',
      images: [],
      model: 'test',
      contextWindow: 8192,
      frontend: false,
      selection: null,
      activePath: null,
      mentions: [],
    })
    expect(explained.kind).toBe('ready')
    if (explained.kind !== 'ready') return
    expect(explained.mode).toBe('readonly')
    expect(explained.preview.kept.at(-1)?.label).not.toContain('/解释')
    expect(composePreview({
      transcript: [],
      draft: '/帮助',
      images: [],
      model: 'test',
      frontend: false,
      selection: null,
      activePath: null,
      mentions: [],
    }).kind).toBe('local')
  })

  it('refuses a picture the model will not see, and estimates one it will', () => {
    expect(composePreview({
      transcript: [],
      draft: '看图',
      images: [image],
      model: 'qwen2.5-coder:7b',
      frontend: false,
      selection: null,
      activePath: null,
      mentions: [],
    }).kind).toBe('no-vision')
    const seen = composePreview({
      transcript: [],
      draft: '看图',
      images: [image],
      model: 'deepseek/deepseek-v4.1-flash',
      contextWindow: 1_000_000,
      frontend: false,
      selection: null,
      activePath: null,
      mentions: [],
    })
    expect(seen.kind).toBe('ready')
    if (seen.kind !== 'ready') return
    expect(seen.preview.kept.at(-1)?.label).toContain('图片 1')
    expect(JSON.stringify(seen.preview)).not.toContain('base64')
  })

  it('drops earlier messages when the window is small', () => {
    const preview = composePreview({
      transcript: [{ role: 'user', content: '旧'.repeat(9000) }, { role: 'assistant', content: '以前' }],
      draft: '现在',
      images: [],
      model: 'test',
      contextWindow: 2048,
      frontend: false,
      selection: null,
      activePath: null,
      mentions: [],
    })
    expect(preview.kind).toBe('ready')
    if (preview.kind !== 'ready') return
    expect(preview.preview.droppedMessages).toBeGreaterThan(0)
    expect(preview.preview.kept.at(-1)?.label).toContain('现在')
    expect(preview.preview.estimatedTokens).toBe(preview.preview.kept.reduce((sum, line) => sum + line.tokens, 0))
  })

  it('includes current verification evidence in the estimate and leaves it out when there is none', () => {
    const leak = 'LEAK data:image/png;base64,CCCC secret-output'
    const verification = {
      editEpoch: 2,
      lastCommand: { command: 'npm test', code: 0, outputExcerpt: leak, at: 1, disposition: 'ran' as const },
      lastTest: { command: 'npm test', code: 0, outputExcerpt: leak, at: 1, disposition: 'ran' as const, fresh: true },
    }
    const base = {
      transcript: [] as { role: 'user'; content: string }[],
      draft: '修一下',
      images: [] as string[],
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
      frontend: false,
      selection: null,
      activePath: null,
      mentions: [],
    }
    const ready = composePreview({ ...base, verification })
    const bare = composePreview(base)
    const empty = composePreview({ ...base, verification: { editEpoch: 9, lastCommand: null, lastTest: null } })
    expect(ready.kind).toBe('ready')
    expect(bare.kind).toBe('ready')
    expect(empty.kind).toBe('ready')
    if (ready.kind !== 'ready' || bare.kind !== 'ready' || empty.kind !== 'ready') return
    expect(ready.preview.kept.map((line) => line.label)).toEqual(['系统提示', '验证证据', '轮次', '修一下'])
    expect(ready.preview.estimatedTokens).toBeGreaterThan(bare.preview.estimatedTokens)
    expect(ready.preview.estimatedTokens - bare.preview.estimatedTokens).toBe(ready.preview.kept[1]?.tokens)
    expect(ready.preview.estimatedTokens).toBe(ready.preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(empty.preview.estimatedTokens).toBe(bare.preview.estimatedTokens)
    expect(empty.preview.kept.some((line) => line.label === '验证证据')).toBe(false)
    expect(JSON.stringify(ready.preview)).not.toContain('base64')
    expect(JSON.stringify(ready.preview)).not.toContain('secret-output')

    const tight = composePreview({
      ...base,
      transcript: [{ role: 'user', content: '旧'.repeat(9000) }],
      draft: '现在',
      contextWindow: 4096,
      verification,
    })
    expect(tight.kind).toBe('ready')
    if (tight.kind !== 'ready') return
    const labels = tight.preview.kept.map((line) => line.label)
    expect(labels.indexOf('上下文说明')).toBeGreaterThanOrEqual(0)
    expect(labels.indexOf('上下文说明')).toBeLessThan(labels.indexOf('验证证据'))
    expect(tight.preview.kept.at(-1)?.label).toContain('现在')
    expect(tight.preview.droppedMessages).toBeGreaterThan(0)
    expect(tight.preview.estimatedTokens).toBe(tight.preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(tight.preview.estimatedTokens).toBe(estimateMessages(fittedPayload(
      pendingTranscript([{ role: 'user', content: '旧'.repeat(9000) }], '现在', [], base.model),
      'default',
      4096,
      verification,
    )))
    expect(JSON.stringify(tight.preview)).not.toContain('base64')
    expect(JSON.stringify(tight.preview)).not.toContain('旧'.repeat(40))
  })

  it('shows a budget notice before the first send and can use live counters', () => {
    const base = {
      transcript: [] as { role: 'user'; content: string }[],
      draft: '修一下',
      images: [] as string[],
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
      frontend: false,
      selection: null,
      activePath: null,
      mentions: [],
    }
    const bare = composePreview(base)
    const ready = composePreview({ ...base, maxRequests: 5, maxSessionTokens: 0, requestsSent: 0, sessionTokens: 30 })
    const later = composePreview({ ...base, maxRequests: 100, requestsSent: 99, sessionTokens: 30 })
    expect(bare.kind).toBe('ready')
    expect(ready.kind).toBe('ready')
    expect(later.kind).toBe('ready')
    if (bare.kind !== 'ready' || ready.kind !== 'ready' || later.kind !== 'ready') return
    expect(bare.preview.kept.some((line) => line.label === '预算')).toBe(false)
    expect(ready.preview.kept.map((line) => line.label)).toEqual(['系统提示', '轮次', '预算', '修一下'])
    expect(ready.preview.estimatedTokens).toBeGreaterThan(bare.preview.estimatedTokens)
    expect(ready.preview.estimatedTokens).toBe(ready.preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(later.preview.estimatedTokens).not.toBe(ready.preview.estimatedTokens)
    expect(later.preview.kept.some((line) => line.label === '预算')).toBe(true)

    const withEvidence = composePreview({
      ...base,
      maxRequests: 4,
      maxSessionTokens: 80_000,
      requestsSent: 0,
      sessionTokens: 100,
      verification: {
        editEpoch: 1,
        lastCommand: null,
        lastTest: { command: 'npm test', code: 0, outputExcerpt: 'secret', at: 1, disposition: 'ran', fresh: true },
      },
    })
    expect(withEvidence.kind).toBe('ready')
    if (withEvidence.kind !== 'ready') return
    expect(withEvidence.preview.kept.map((line) => line.label)).toEqual(['系统提示', '验证证据', '轮次', '预算', '修一下'])
  })

  it('previews round 1 of a new stretch, or the current round of a mid-stretch resume', () => {
    const base = {
      transcript: [] as { role: 'user'; content: string }[],
      draft: '修一下',
      images: [] as string[],
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
      frontend: false,
      selection: null,
      activePath: null,
      mentions: [],
    }
    const first = composePreview(base)
    const later = composePreview({ ...base, toolRound: 4 })
    const last = composePreview({ ...base, toolRound: MAX_ROUNDS - 1 })
    expect(first.kind).toBe('ready')
    expect(later.kind).toBe('ready')
    expect(last.kind).toBe('ready')
    if (first.kind !== 'ready' || later.kind !== 'ready' || last.kind !== 'ready') return
    const tokens = (label: string, preview: typeof first.preview) => preview.kept.find((line) => line.label === label)?.tokens
    expect(first.preview.kept.some((line) => line.label === '轮次')).toBe(true)
    expect(first.preview.kept.some((line) => line.label === '预算')).toBe(false)
    expect(tokens('轮次', first.preview)).toBe(estimateMessages([{ role: 'system', content: toolRoundNotice() }]))
    expect(tokens('轮次', later.preview)).toBe(estimateMessages([{ role: 'system', content: toolRoundNotice({ round: 4 }) }]))
    expect(tokens('轮次', last.preview)).toBe(estimateMessages([{ role: 'system', content: toolRoundNotice({ round: MAX_ROUNDS - 1 }) }]))
    expect(last.preview.estimatedTokens).toBeGreaterThan(first.preview.estimatedTokens)
    expect(first.preview.estimatedTokens).toBe(first.preview.kept.reduce((sum, line) => sum + line.tokens, 0))
    expect(last.preview.estimatedTokens).toBe(last.preview.kept.reduce((sum, line) => sum + line.tokens, 0))
  })

  it('labels unsaved paths 未保存 and counts them, including a mid-stretch resume', () => {
    const secret = 'sk-live-SECRET draft text'
    const base = {
      transcript: [] as { role: 'user'; content: string }[],
      draft: '修一下',
      images: [] as string[],
      model: 'qwen2.5-coder:7b',
      contextWindow: 32_768,
      frontend: false,
      selection: null,
      activePath: null,
      mentions: [],
    }
    const clean = composePreview(base)
    const dirty = composePreview({ ...base, unsavedPaths: ['src/b.js', 'src/a.js'] })
    const resumed = composePreview({
      ...base,
      unsavedPaths: ['src/a.js'],
      toolRound: 4,
      maxRequests: 4,
      requestsSent: 2,
      sessionTokens: 30,
      verification: {
        editEpoch: 1,
        lastCommand: null,
        lastTest: { command: 'npm test', code: 0, outputExcerpt: secret, at: 1, disposition: 'ran', fresh: true },
      },
    })
    expect(clean.kind).toBe('ready')
    expect(dirty.kind).toBe('ready')
    expect(resumed.kind).toBe('ready')
    if (clean.kind !== 'ready' || dirty.kind !== 'ready' || resumed.kind !== 'ready') return
    expect(clean.preview.kept.some((line) => line.label === '未保存')).toBe(false)
    expect(dirty.preview.kept.map((line) => line.label)).toEqual(['系统提示', '未保存', '轮次', '修一下'])
    const line = dirty.preview.kept.find((item) => item.label === '未保存')
    expect(line?.tokens).toBe(estimateMessages([{ role: 'system', content: unsavedNotice(['src/a.js', 'src/b.js']) ?? '' }]))
    expect(dirty.preview.estimatedTokens).toBe(clean.preview.estimatedTokens + (line?.tokens ?? 0))
    expect(dirty.preview.estimatedTokens).toBe(dirty.preview.kept.reduce((sum, item) => sum + item.tokens, 0))
    expect(JSON.stringify(dirty.preview)).not.toContain(secret)
    const labels = resumed.preview.kept.map((item) => item.label)
    expect(labels).toEqual(['系统提示', '验证证据', '未保存', '轮次', '预算', '修一下'])
    expect(resumed.preview.estimatedTokens).toBe(resumed.preview.kept.reduce((sum, item) => sum + item.tokens, 0))
    expect(resumed.preview.estimatedTokens).toBeGreaterThan(dirty.preview.estimatedTokens)
    expect(JSON.stringify(resumed.preview)).not.toContain(secret)
    expect(JSON.stringify(resumed.preview)).not.toContain('base64')
  })
})
