import { describe, expect, it } from 'vitest'
import { activeLimit, budgetStartMessage, budgetStopMessage, checkBudget } from './budget'

describe('budget gate', () => {
  it('allows a request under the limit', () => {
    expect(checkBudget({ maxRequests: 3, maxSessionTokens: 200, requestsSent: 1, sessionTokens: 40, nextPromptTokens: 50 })).toEqual({ ok: true })
    expect(checkBudget({ maxRequests: 3, requestsSent: 2, sessionTokens: 0, nextPromptTokens: 10 }).ok).toBe(true)
    expect(checkBudget({ maxSessionTokens: 100, requestsSent: 0, sessionTokens: 20, nextPromptTokens: 79 }).ok).toBe(true)
  })

  it('blocks when the request count is at or over the limit', () => {
    expect(checkBudget({ maxRequests: 2, requestsSent: 2, sessionTokens: 0, nextPromptTokens: 1 })).toEqual({ ok: false, requests: true, tokens: false })
    expect(checkBudget({ maxRequests: 2, requestsSent: 5, sessionTokens: 0, nextPromptTokens: 1 })).toMatchObject({ ok: false, requests: true })
  })

  it('blocks when the next prompt would meet or pass the token budget', () => {
    expect(checkBudget({ maxSessionTokens: 200, requestsSent: 0, sessionTokens: 100, nextPromptTokens: 100 })).toEqual({ ok: false, requests: false, tokens: true })
    expect(checkBudget({ maxSessionTokens: 200, requestsSent: 0, sessionTokens: 150, nextPromptTokens: 80 })).toMatchObject({ ok: false, tokens: true })
    expect(checkBudget({ maxSessionTokens: 200, requestsSent: 0, sessionTokens: 200, nextPromptTokens: 0 })).toMatchObject({ ok: false, tokens: true })
    expect(checkBudget({ maxSessionTokens: 200, requestsSent: 0, sessionTokens: 240, nextPromptTokens: 1 })).toMatchObject({ ok: false, tokens: true })
  })

  it('reports both reasons when both limits are reached', () => {
    expect(checkBudget({ maxRequests: 1, maxSessionTokens: 10, requestsSent: 1, sessionTokens: 10, nextPromptTokens: 5 })).toEqual({
      ok: false,
      requests: true,
      tokens: true,
    })
  })

  it('treats 0, empty, and invalid limits as unlimited', () => {
    const heavy = { requestsSent: 40, sessionTokens: 9_000, nextPromptTokens: 8_000 }
    expect(checkBudget(heavy).ok).toBe(true)
    expect(checkBudget({ ...heavy, maxRequests: 0, maxSessionTokens: 0 }).ok).toBe(true)
    expect(checkBudget({ ...heavy, maxRequests: undefined, maxSessionTokens: undefined }).ok).toBe(true)
    expect(checkBudget({ ...heavy, maxRequests: -3, maxSessionTokens: Number.NaN }).ok).toBe(true)
    expect(checkBudget({ ...heavy, maxRequests: Number.POSITIVE_INFINITY, maxSessionTokens: -1 }).ok).toBe(true)
    expect(activeLimit(0)).toBeNull()
    expect(activeLimit(undefined)).toBeNull()
    expect(activeLimit(2.9)).toBe(2)
  })

  it('explains a stop without inviting another automatic round', () => {
    const block = { ok: false as const, requests: true, tokens: true }
    const stop = budgetStopMessage(block, { maxRequests: 2, maxSessionTokens: 8000 })
    expect(stop).toContain('暂停')
    expect(stop).toContain('2')
    expect(stop).toContain('估计')
    expect(stop).not.toContain('继续')
    const start = budgetStartMessage({ ok: false, requests: false, tokens: true }, { maxSessionTokens: 8000 }, 7900, 400)
    expect(start).toContain('没有发送')
    expect(start).not.toContain('继续')
    const already = budgetStartMessage({ ok: false, requests: false, tokens: true }, { maxSessionTokens: 100 }, 150, 20)
    expect(already).toContain('到达上限')
  })
})
