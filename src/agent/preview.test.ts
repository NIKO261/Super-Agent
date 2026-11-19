import { describe, expect, it } from 'vitest'
import type { OaiMessage } from './openai'
import { systemPrompt } from './prompt'
import { estimateMessages } from './usage'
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
})
