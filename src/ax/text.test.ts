import { describe, expect, it } from 'vitest'
import { AX_LIMITS, clipBlock, clipFailedPs, clipFailedWithin } from './text'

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

describe('clipFailedPs', () => {
  it('returns a log that already fits, including newline folding', () => {
    expect(clipFailedPs('ERROR: boom\r\n', 10, 100)).toBe('ERROR: boom')
    expect(clipFailedPs('all good\r\n', 10, 100)).toBe('all good')
    expect(clipFailedPs('a\rb', 10, 100)).toBe('a\nb')
    expect(clipFailedPs('ERROR: boom', 0, 10)).toBe('')
    expect(clipFailedPs('ERROR: boom', 10, 0)).toBe('')
  })

  it('falls back to clipBlock when the omitted middle has no failure line', () => {
    const lines = Array.from({ length: 20 }, (_, index) => (index === 19 ? 'FAIL 1' : `L${index}`))
    const text = lines.join('\n')
    expect(clipFailedPs(text, 6, 1000)).toBe(clipBlock(text, 6, 1000))
    expect(clipFailedPs(text, AX_LIMITS.psLines, AX_LIMITS.psChars)).toBe(
      clipBlock(text, AX_LIMITS.psLines, AX_LIMITS.psChars),
    )
    expect(clipBlock(text, 6, 1000).endsWith('FAIL 1')).toBe(true)
  })

  it('does not change clipBlock when a failure line sits in the middle', () => {
    const lines = Array.from({ length: 10 }, (_, index) => (index === 5 ? 'ERROR middle' : `L${index}`))
    const result = clipBlock(lines.join('\n'), 4, 1000)
    expect(result.startsWith('L0\nL1\n# +')).toBe(true)
    expect(result.endsWith('\nL8\nL9')).toBe(true)
    expect(result).not.toContain('ERROR middle')
  })

  it('keeps a mid-log failure and two lines above it, with one marker per gap', () => {
    const lines = Array.from({ length: 20 }, (_, index) => `n${index}`)
    lines[4] = 'src/a.test.ts:10'
    lines[5] = 'suite > adds'
    lines[6] = 'AssertionError: expected 1'
    const text = lines.join('\n')
    const result = clipFailedPs(text, 8, 1000)
    expectKept(result, text, [
      'n0\nn1',
      'src/a.test.ts:10\nsuite > adds\nAssertionError: expected 1',
      'n17\nn18\nn19',
    ])
    expect(result.split('AssertionError: expected 1')).toHaveLength(2)
    expect(clipBlock(text, 8, 1000)).not.toContain('AssertionError')
  })

  it('uses a separate marker for each omitted span when two failures are apart', () => {
    const lines = Array.from({ length: 20 }, (_, index) => `n${index}`)
    lines[6] = 'ERROR one'
    lines[12] = 'ERROR two'
    const text = lines.join('\n')
    const result = clipFailedPs(text, 8, 1000)
    expectKept(result, text, ['n0', 'n4\nn5\nERROR one', 'n10\nn11\nERROR two', 'n19'])
    expect(result.split('ERROR one')).toHaveLength(2)
    expect(result.split('ERROR two')).toHaveLength(2)
    expect(result.match(/# \+\d+/g)).toHaveLength(3)
  })

  it('does not repeat a failure line already kept in the head or the tail', () => {
    const headOnly = Array.from({ length: 12 }, (_, index) => `L${index}`)
    headOnly[1] = 'ERROR head'
    const headText = headOnly.join('\n')
    const headResult = clipFailedPs(headText, 4, 1000)
    expect(headResult).toBe(clipBlock(headText, 4, 1000))
    expect(headResult.split('ERROR head')).toHaveLength(2)

    const lines = Array.from({ length: 16 }, (_, index) => `L${index}`)
    lines[8] = 'ERROR middle'
    lines[15] = 'ERROR tail'
    const text = lines.join('\n')
    const result = clipFailedPs(text, 6, 1000)
    expectKept(result, text, ['L0', 'L6\nL7\nERROR middle', 'L14\nERROR tail'])
    expect(result.split('ERROR middle')).toHaveLength(2)
    expect(result.split('ERROR tail')).toHaveLength(2)
  })

  it('keeps each failure anchor from the omitted middle', () => {
    const anchors = [
      'FAIL case',
      'FAILED case',
      'FAILURE case',
      'ERROR case',
      'Error: boom',
      'AssertionError: x',
      'NullPointerException',
      'panic: boom',
      'not ok 1 - no',
      'NOT OK 2',
      'src/a.ts(1,1): error TS2322: no',
      'Expected: 1',
      'Actual: 2',
      '✖ boom',
      '× boom',
      '✗ boom',
    ]
    for (const anchor of anchors) {
      const lines = [...Array(12).fill('noise'), anchor, ...Array(12).fill('noise')]
      const text = lines.join('\n')
      const result = clipFailedPs(text, 4, 1000)
      expect(result, anchor).toContain(anchor)
      expect(clipBlock(text, 4, 1000), anchor).not.toContain(anchor)
      expectWithinFailedCaps(text, 4, 1000)
    }
  })

  it('ignores words that only look like anchors', () => {
    const lines = Array.from({ length: 12 }, () => 'errorless exceptional not okay panic at')
    lines[6] = 'the unexpected value was actually fine'
    const text = lines.join('\n')
    expect(clipFailedPs(text, 4, 500)).toBe(clipBlock(text, 4, 500))
  })

  it('folds CRLF before matching and keeps the failure line', () => {
    const raw = ['boot', 'more', 'noise', 'noise2', 'ERROR: boom', 'end1', 'end2', 'end3'].join('\r\n')
    const result = clipFailedPs(raw, 4, 200)
    expect(result).not.toContain('\r')
    expect(result).toContain('ERROR: boom')
    expect(result).toBe(clipFailedPs(raw.replaceAll('\r\n', '\n'), 4, 200))
    expectWithinFailedCaps(raw, 4, 200)
  })

  it('stays inside both ps caps and counts each omitted span', () => {
    const lines = Array.from({ length: 80 }, () => 'x'.repeat(100))
    lines[38] = 'src/app.test.ts:12:1'
    lines[39] = 'suite > adds'
    lines[40] = 'AssertionError: expected true to be false'
    const text = lines.join('\n')
    const result = clipFailedPs(text, AX_LIMITS.psLines, AX_LIMITS.psChars)
    expect(result).toContain('src/app.test.ts:12:1\nsuite > adds\nAssertionError: expected true to be false')
    expect(result.split('AssertionError: expected true to be false')).toHaveLength(2)
    expect(clipBlock(text, AX_LIMITS.psLines, AX_LIMITS.psChars)).not.toContain('AssertionError')
    expectWithinFailedCaps(text, AX_LIMITS.psLines, AX_LIMITS.psChars)

    const crowded = Array.from({ length: 30 }, (_, index) => `ERROR ${index}`).join('\n')
    const crowdedResult = clipFailedPs(crowded, 6, 1000)
    expect(crowdedResult).toContain('ERROR 3\nERROR 4\nERROR 5\nERROR 6\nERROR 7\nERROR 8')
    expect(crowdedResult).not.toContain('ERROR 0')
    expect(crowdedResult).not.toContain('ERROR 9')
    expectWithinFailedCaps(crowded, 6, 1000)
  })

  it('keeps the error inside one over-long line and still holds the char cap', () => {
    const text = `${'H'.repeat(30)} ERROR: boom ${'T'.repeat(30)}`
    const result = clipFailedPs(text, 4, 20)
    expect(result).toContain('ERROR: boom')
    expect(result.split('ERROR: boom')).toHaveLength(2)
    expectWithinFailedCaps(text, 4, 20)
    expect(keptBody(result).chars).toBeLessThanOrEqual(20)
  })

  it('keeps a character-budget failure clip and leaves a quiet middle to the caller', () => {
    const quiet = `${'H'.repeat(40)}MIDDLE${'T'.repeat(40)}`
    expect(clipFailedWithin(quiet, 20)).toBeNull()
    expect(clipFailedWithin('ERROR: boom', 0)).toBeNull()

    const lines = Array.from({ length: 20 }, (_, index) => `n${index}-${'x'.repeat(12)}`)
    lines[8] = 'src/a.test.ts:10'
    lines[9] = 'suite > adds'
    lines[10] = 'AssertionError: expected 1'
    const text = lines.join('\n')
    const result = clipFailedWithin(text, 80)
    expect(result).toContain('src/a.test.ts:10\nsuite > adds\nAssertionError: expected 1')
    expect(keptBody(result ?? '').chars).toBeLessThanOrEqual(80)
    expect(result).not.toBe(clipBlock(text, 81, 80))

    const wide = `${'H'.repeat(30)} ERROR: boom ${'T'.repeat(30)}`
    const windowed = clipFailedWithin(wide, 24)
    expect(windowed).toContain('ERROR: boom')
    expect(windowed?.split('ERROR: boom')).toHaveLength(2)
    expect(keptBody(windowed ?? '').chars).toBeLessThanOrEqual(24)
  })

  it('holds both caps for failed logs that mix hits and noise', () => {
    let state = 1
    const rand = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state
    }
    const alphabet = 'ab \n\r'
    for (let sample = 0; sample < 100; sample += 1) {
      const length = rand() % 120
      let raw = ''
      for (let index = 0; index < length; index += 1) raw += alphabet[rand() % alphabet.length]
      if (rand() % 2 === 0) raw += '\nERROR: boom\n'
      if (rand() % 3 === 0) raw = raw.replaceAll('\n', '\r\n')
      expectWithinFailedCaps(raw, (rand() % 9) + 1, (rand() % 40) + 1)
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

function expectWithinFailedCaps(text: string, maxLines: number, maxChars: number) {
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trimEnd()
  const result = clipFailedPs(text, maxLines, maxChars)
  const where = JSON.stringify({ text, maxLines, maxChars, result })
  if (!normalized || maxLines <= 0 || maxChars <= 0) {
    expect(result, where).toBe('')
    return
  }
  if (normalized.split('\n').length <= maxLines && normalized.length <= maxChars) {
    expect(result, where).toBe(normalized)
    return
  }
  const body = keptBody(result)
  expect(body.lines, where).toBeLessThanOrEqual(maxLines)
  expect(body.chars, where).toBeLessThanOrEqual(maxChars)
  expect(body.chars + body.marks.reduce((sum, mark) => sum + mark, 0), where).toBe(normalized.length)
  expect(result, where).not.toContain('\r')
  expect(result, where).not.toContain('# +truncated')
}

function expectKept(result: string, normalized: string, parts: string[]) {
  let cursor = 0
  const chunks: string[] = []
  for (const part of parts) {
    const at = normalized.indexOf(part, cursor)
    expect(at, part).toBeGreaterThanOrEqual(cursor)
    if (at > cursor) chunks.push(`# +${at - cursor}`)
    chunks.push(part)
    cursor = at + part.length
  }
  if (cursor < normalized.length) chunks.push(`# +${normalized.length - cursor}`)
  expect(result).toBe(chunks.join('\n'))
}

function keptBody(result: string): { lines: number; chars: number; marks: number[] } {
  if (!result) return { lines: 0, chars: 0, marks: [] }
  const groups: string[][] = []
  let current: string[] = []
  const marks: number[] = []
  for (const row of result.split('\n')) {
    const mark = /^# \+(\d+)$/.exec(row)
    if (mark) {
      marks.push(Number(mark[1]))
      groups.push(current)
      current = []
    } else {
      current.push(row)
    }
  }
  groups.push(current)
  let lines = 0
  let chars = 0
  for (const group of groups) {
    if (group.length === 0) continue
    chars += group.join('\n').length
    lines += group.length
  }
  return { lines, chars, marks }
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
