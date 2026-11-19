import { describe, expect, it } from 'vitest'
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
})
