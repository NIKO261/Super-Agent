const duration = `const UNIT_MS = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
}

export function parseDuration(input) {
  if (typeof input !== 'string') {
    throw new TypeError('duration must be a string')
  }
  const text = input.trim()
  if (!text) throw new Error('duration is empty')

  const match = text.match(/^(\\d+)(ms|s|m|h|d|w)$/)
  if (!match) throw new Error(\`invalid duration: \${input}\`)
  const value = Number(match[1])
  const unit = match[2]
  return value * UNIT_MS[unit]
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error('duration must be a non-negative finite number')
  }
  if (ms === 0) return '0ms'
  const order = ['w', 'd', 'h', 'm', 's', 'ms']
  const parts = []
  let rest = Math.floor(ms)
  for (const unit of order) {
    const size = UNIT_MS[unit]
    if (rest >= size) {
      const count = Math.floor(rest / size)
      parts.push(\`\${count}\${unit}\`)
      rest -= count * size
    }
  }
  return parts.join(' ')
}
`

const index = `export { parseDuration, formatDuration } from './duration.js'
`

const tests = `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseDuration, formatDuration } from '../src/duration.js'

test('parses milliseconds and seconds', () => {
  assert.equal(parseDuration('1500ms'), 1500)
  assert.equal(parseDuration('2s'), 2000)
})

test('parses fractional hours', () => {
  assert.equal(parseDuration('1.5h'), 90 * 60 * 1000)
})

test('parses mixed groups with spaces', () => {
  assert.equal(parseDuration('1h 20m'), 80 * 60 * 1000)
  assert.equal(parseDuration('1h20m'), 80 * 60 * 1000)
})

test('rejects empty and unknown units', () => {
  assert.throws(() => parseDuration(''), /empty/)
  assert.throws(() => parseDuration('3y'), /invalid/)
})

test('formats back to a stable string', () => {
  assert.equal(formatDuration(0), '0ms')
  assert.equal(formatDuration(90 * 60 * 1000), '1h 30m')
  assert.equal(formatDuration(1500), '1s 500ms')
})
`

const readme = `# lumen

把紧凑时长写成毫秒，再写回去。

\`\`\`js
parseDuration('1.5h') === 5400000
parseDuration('1h 20m') === 4800000
formatDuration(1500) === '1s 500ms'
\`\`\`

单位是 \`ms\` \`s\` \`m\` \`h\` \`d\` \`w\`。数字可以带小数，几段之间可以有空格。空字符串和未知单位要抛错。
`

const pkg = `{
  "name": "lumen",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test"
  }
}
`

export const SAMPLE_LABEL = 'lumen'

export const sampleFiles: Record<string, string> = {
  'README.md': readme,
  'package.json': pkg,
  'src/duration.js': duration,
  'src/index.js': index,
  'tests/duration.test.js': tests,
}
