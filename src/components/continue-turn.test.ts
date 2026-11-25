import { describe, expect, it } from 'vitest'
import { continueTurnVisible } from './continue-turn'

const paused = { role: 'assistant', continuable: true }
const user = { role: 'user' }

describe('continue turn control', () => {
  it('shows on the latest paused assistant turn and hides while a turn is running', () => {
    const messages = [user, paused]
    expect(continueTurnVisible(false, messages, 1)).toBe(true)
    expect(continueTurnVisible(true, messages, 1)).toBe(false)
    expect(continueTurnVisible(false, messages, 0)).toBe(false)
  })

  it('hides after a newer turn, on a finished reply, and when the bubble is a retryable failure', () => {
    const later = [user, paused, user, { role: 'assistant', content: '好' }]
    expect(continueTurnVisible(false, later, 1)).toBe(false)
    expect(continueTurnVisible(false, later, 3)).toBe(false)
    expect(continueTurnVisible(false, [user, { role: 'assistant' }], 1)).toBe(false)
    expect(continueTurnVisible(false, [user, { role: 'assistant', retryable: true }], 1)).toBe(false)
    expect(continueTurnVisible(false, [user, { role: 'assistant', continuable: true, retryable: true }], 1)).toBe(false)
  })
})
