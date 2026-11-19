import { describe, expect, it } from 'vitest'
import { diskContent, diskTranscript, isAllowedImageType, isImageDataUrl, turnToSend, userContentParts } from './images'

const png = 'data:image/png;base64,aaaa'

describe('image parts', () => {
  it('keeps a text-only message as a string', () => {
    expect(userContentParts('看代码', [])).toBe('看代码')
    expect(userContentParts('看代码', ['https://example.com/a.png', 'data:text/html;base64,aaaa'])).toBe('看代码')
  })

  it('includes only inline image parts', () => {
    expect(isImageDataUrl(png)).toBe(true)
    expect(isImageDataUrl('data:image/svg+xml;base64,aaaa')).toBe(false)
    expect(isAllowedImageType('image/jpeg')).toBe(true)
    expect(isAllowedImageType('image/svg+xml')).toBe(false)
    expect(userContentParts('看这张图', ['https://example.com/a.png', png])).toEqual([
      { type: 'text', text: '看这张图' },
      { type: 'image_url', image_url: { url: png } },
    ])
  })

  it('does not clear a draft when the model cannot see the attached pictures', () => {
    expect(turnToSend('  修一下  ', 1, false)).toEqual({ ok: false, reason: 'no-vision' })
    expect(turnToSend('   ', 0, true)).toEqual({ ok: false, reason: 'empty' })
    expect(turnToSend('  看这张图  ', 2, true)).toEqual({ ok: true, text: '看这张图', images: true })
    expect(turnToSend('   ', 1, true)).toEqual({ ok: true, text: '请看附图。', images: true })
  })

  it('strips image bytes from the saved transcript without touching the live message', () => {
    const live = { role: 'user' as const, content: [{ type: 'text' as const, text: '看这张图' }, { type: 'image_url' as const, image_url: { url: png } }] }
    const saved = diskTranscript([live, { role: 'assistant' as const, content: '好' }])
    expect(saved[0]?.content).toBe('看这张图')
    expect(JSON.stringify(saved)).not.toContain('base64')
    expect(live.content).toEqual([
      { type: 'text', text: '看这张图' },
      { type: 'image_url', image_url: { url: png } },
    ])
    expect(diskContent('plain')).toBe('plain')
  })
})
