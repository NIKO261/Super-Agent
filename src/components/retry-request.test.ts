import { describe, expect, it } from 'vitest'
import { retryRequestVisible } from './retry-request'

const failed = { role: 'assistant', retryable: true }
const user = { role: 'user' }

describe('retry request control', () => {
  it('shows on the latest failed assistant turn and hides while a turn is running', () => {
    const messages = [user, failed]
    expect(retryRequestVisible(false, messages, 1)).toBe(true)
    expect(retryRequestVisible(true, messages, 1)).toBe(false)
    expect(retryRequestVisible(false, messages, 0)).toBe(false)
  })

  it('hides after a newer turn, and stays hidden when the failure was not retryable', () => {
    const messages = [user, failed, user, { role: 'assistant', content: '好' }]
    expect(retryRequestVisible(false, messages, 1)).toBe(false)
    expect(retryRequestVisible(false, messages, 3)).toBe(false)
    expect(retryRequestVisible(false, [user, { role: 'assistant' }], 1)).toBe(false)
  })
})
