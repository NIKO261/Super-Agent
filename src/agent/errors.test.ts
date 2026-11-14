import { describe, expect, it } from 'vitest'
import { describeFailure } from './errors'
import { ModelError } from './openai'

describe('describeFailure', () => {
  const base = 'http://x/v1'
  it('explains common failures in plain words', () => {
    expect(describeFailure(new ModelError('boom', undefined, false, true), base)).toContain(base)
    expect(describeFailure(new ModelError('bad key', 401), base)).toContain('API Key')
    expect(describeFailure(new ModelError('nope', 404), base)).toContain('模型名')
    expect(describeFailure(new ModelError('slow down', 429), base)).toContain('429')
    expect(describeFailure(new ModelError('weird', 500), base)).toContain('weird')
  })
  it('handles aborts and unknown errors', () => {
    const abort = new Error('x')
    abort.name = 'AbortError'
    expect(describeFailure(abort, base)).toBe('已停止')
    expect(describeFailure(new Error('oops'), base)).toContain('oops')
    expect(describeFailure('string', base)).toContain('未知错误')
  })
})
