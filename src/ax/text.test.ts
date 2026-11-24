import { describe, expect, it } from 'vitest'
import { AX_LIMITS, clipBlock } from './text'

describe('clipBlock', () => {
  it('returns text that fits both caps, with the same newline folding and trim', () => {
    expect(clipBlock('hello', 10, 100)).toBe('hello')
    expect(clipBlock('a\r\nb\r\n', 10, 100)).toBe('a\nb')
    expect(clipBlock('a\rb', 10, 100)).toBe('a\nb')
    expect(clipBlock('  hi  \n', 10, 100)).toBe('  hi')
    expect(clipBlock('a\nb\n', 2, 100)).toBe('a\nb')
    expect(clipBlock('abcd', 1, 4)).toBe('abcd')
    expect(clipBlock('a\nb', 2, 3)).toBe('a\nb')
    expect(clipBlock('hi   ', 1, 2)).toBe('hi')
  })

  it('omits the marker when the body would be empty', () => {
    expect(clipBlock('', 10, 100)).toBe('')
    expect(clipBlock('\r\n', 10, 100)).toBe('')
    expect(clipBlock('   \n\t', 1, 1)).toBe('')
    expect(clipBlock('hello', 0, 100)).toBe('')
    expect(clipBlock('hello', 10, 0)).toBe('')
    expect(clipBlock('x'.repeat(20), 5, 0)).toBe('')
  })

  it('keeps a head and a tail when the line cap is exceeded', () => {
    const text = Array.from({ length: 10 }, (_, index) => `L${index}`).join('\n')
    expect(clipBlock(text, 4, 1000)).toBe('L0\nL1\n# +19\nL8\nL9')
  })

  it('keeps a head and a tail when the char cap is exceeded', () => {
    const text = `${'H'.repeat(10)}MIDDLE${'T'.repeat(10)}`
    expect(clipBlock(text, 10, 10)).toBe(`${'H'.repeat(5)}\n# +16\n${'T'.repeat(5)}`)
    expect(clipBlock('abcd', 10, 3)).toBe('a\n# +1\ncd')
  })

  it('applies both caps and gives an odd remainder to the tail', () => {
    const wide = Array.from({ length: 6 }, () => 'abcdefghij').join('\n')
    expect(clipBlock(wide, 4, 16)).toBe('abcdefgh\n# +49\ncdefghij')
    const lines = Array.from({ length: 9 }, (_, index) => String(index)).join('\n')
    expect(clipBlock(lines, 5, 1000)).toBe('0\n1\n# +9\n6\n7\n8')
  })

  it('keeps the real ps caps and a trailing summary', () => {
    expect(AX_LIMITS.psLines).toBe(60)
    expect(AX_LIMITS.psChars).toBe(4000)

    const lines = Array.from({ length: 90 }, (_, index) => `L${index}`)
    const byLines = lines.join('\n')
    const head = lines.slice(0, 30).join('\n')
    const tail = lines.slice(60).join('\n')
    const omitted = byLines.length - head.length - tail.length
    const lineResult = clipBlock(byLines, AX_LIMITS.psLines, AX_LIMITS.psChars)
    expect(omitted).toBe(121)
    expect(lineResult).toBe(`${head}\n# +${omitted}\n${tail}`)
    expect(lineResult.split('\n')).toHaveLength(AX_LIMITS.psLines + 1)

    const byChars = `${'H'.repeat(2500)}MIDDLE${'T'.repeat(2500)}`
    const charResult = clipBlock(byChars, AX_LIMITS.psLines, AX_LIMITS.psChars)
    expect(charResult).toBe(`${'H'.repeat(2000)}\n# +1006\n${'T'.repeat(2000)}`)
    expect(charResult.length).toBeGreaterThan(AX_LIMITS.psChars)

    const row = 'x'.repeat(100)
    const both = Array.from({ length: 80 }, () => row)
    both[0] = `START${'s'.repeat(95)}`
    both[79] = `FAIL summary${'f'.repeat(88)}`
    const bothText = both.join('\n')
    const bothResult = clipBlock(bothText, AX_LIMITS.psLines, AX_LIMITS.psChars)
    const kept = splitKept(bothResult)
    expect(bothResult.startsWith('START')).toBe(true)
    expect(bothResult.endsWith(both[79] ?? '')).toBe(true)
    expect(kept.head.length).toBe(2000)
    expect(kept.tail.length).toBe(2000)
    expect(kept.head.split('\n').length + kept.tail.split('\n').length).toBeLessThanOrEqual(AX_LIMITS.psLines)
    expect(kept.omitted).toBe(bothText.length - 4000)
    expect(bothResult).not.toContain('# +truncated')
  })

  it('stays inside both caps and counts the omitted middle', () => {
    let state = 1
    const rand = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state
    }
    const alphabet = 'ab \n\r'
    for (let sample = 0; sample < 200; sample += 1) {
      const length = rand() % 80
      let raw = ''
      for (let index = 0; index < length; index += 1) raw += alphabet[rand() % alphabet.length]
      if (rand() % 3 === 0) raw = raw.replaceAll('\n', '\r\n')
      expectWithinCaps(raw, rand() % 9, rand() % 40)
    }
  })
})

function expectWithinCaps(text: string, maxLines: number, maxChars: number) {
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trimEnd()
  const result = clipBlock(text, maxLines, maxChars)
  const where = JSON.stringify({ text, maxLines, maxChars, result })
  if (!normalized || maxLines <= 0 || maxChars <= 0) {
    expect(result, where).toBe('')
    return
  }
  if (normalized.split('\n').length <= maxLines && normalized.length <= maxChars) {
    expect(result, where).toBe(normalized)
    return
  }
  const kept = splitKept(result)
  const keptLines = (kept.head ? kept.head.split('\n').length : 0) + (kept.tail ? kept.tail.split('\n').length : 0)
  expect(keptLines, where).toBeLessThanOrEqual(maxLines)
  expect(kept.head.length + kept.tail.length, where).toBeLessThanOrEqual(maxChars)
  expect(kept.omitted, where).toBe(normalized.length - kept.head.length - kept.tail.length)
  expect(normalized.startsWith(kept.head), where).toBe(true)
  expect(normalized.endsWith(kept.tail), where).toBe(true)
  expect(result, where).not.toContain('# +truncated')
}

function splitKept(result: string): { head: string; tail: string; omitted: number } {
  const lines = result.split('\n')
  const index = lines.findIndex((line) => /^# \+\d+$/.test(line))
  expect(index).toBeGreaterThanOrEqual(0)
  const mark = /^# \+(\d+)$/.exec(lines[index] ?? '')
  return {
    head: lines.slice(0, index).join('\n'),
    tail: lines.slice(index + 1).join('\n'),
    omitted: Number(mark?.[1]),
  }
}
