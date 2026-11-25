import { describe, expect, it } from 'vitest'
import { activeLimit, BUDGET_NOTICE_PREFIX, budgetNotice, budgetStartMessage, budgetStopMessage, checkBudget } from './budget'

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
    expect(stop).toContain('调高上限')
    expect(stop).toContain('继续')
    expect(stop).toContain('不会自己再请求')
    expect(stop).not.toContain('自动')
    const start = budgetStartMessage({ ok: false, requests: false, tokens: true }, { maxSessionTokens: 8000 }, 7900, 400)
    expect(start).toContain('没有发送')
    expect(start).not.toContain('继续')
    const already = budgetStartMessage({ ok: false, requests: false, tokens: true }, { maxSessionTokens: 100 }, 150, 20)
    expect(already).toContain('到达上限')
  })
})

describe('budget notice', () => {
  it('stays off when both caps are inactive', () => {
    const input = { requestsSent: 4, sessionTokens: 9_000, promptTokens: 800 }
    expect(budgetNotice(input)).toBeNull()
    expect(budgetNotice({ ...input, maxRequests: 0, maxSessionTokens: 0 })).toBeNull()
    expect(budgetNotice({ ...input, maxRequests: undefined, maxSessionTokens: undefined })).toBeNull()
    expect(budgetNotice({ ...input, maxRequests: -3, maxSessionTokens: Number.NaN })).toBeNull()
    expect(budgetNotice({ ...input, maxRequests: Number.POSITIVE_INFINITY, maxSessionTokens: -1 })).toBeNull()
  })

  it('counts this attempt the way the loop does, and names how many may follow', () => {
    expect(budgetNotice({ maxRequests: 5, requestsSent: 0, sessionTokens: 0, promptTokens: 10 })).toBe(
      `${BUDGET_NOTICE_PREFIX}: This is request 1 of 5, so 4 further completions may follow.`,
    )
    expect(budgetNotice({ maxRequests: 5, requestsSent: 2, sessionTokens: 0, promptTokens: 10 })).toBe(
      `${BUDGET_NOTICE_PREFIX}: This is request 3 of 5, so 2 further completions may follow.`,
    )
    expect(budgetNotice({ maxRequests: 5, requestsSent: 3, sessionTokens: 0, promptTokens: 10 })).toBe(
      `${BUDGET_NOTICE_PREFIX}: This is request 4 of 5, so 1 further completion may follow.`,
    )
  })

  it('tells the model to wrap up on the last allowed request', () => {
    const text = budgetNotice({ maxRequests: 1, requestsSent: 0, sessionTokens: 0, promptTokens: 10 })
    expect(text).toBe(
      `${BUDGET_NOTICE_PREFIX}: This is request 1 of 1, so no further completions may follow. This is the last allowed request. Finish in this reply and do not start tool work you cannot finish.`,
    )
  })

  it('states the token estimate, including this prompt, and wraps up when the remainder is small', () => {
    const roomy = budgetNotice({ maxSessionTokens: 8000, requestsSent: 0, sessionTokens: 1200, promptTokens: 800 })
    expect(roomy).toBe(
      `${BUDGET_NOTICE_PREFIX}: Session tokens already used are about 1.2k (estimate). This prompt is about 800 (estimate, including this notice). The cap is 8.0k. About 6.0k tokens remain for this completion and later prompts (estimate).`,
    )
    expect(roomy).not.toContain('Finish in this reply')

    const tight = budgetNotice({ maxSessionTokens: 2000, requestsSent: 4, sessionTokens: 1000, promptTokens: 800 })
    expect(tight).toContain('Session tokens already used are about 1.0k (estimate).')
    expect(tight).toContain('This prompt is about 800 (estimate, including this notice).')
    expect(tight).toContain('The cap is 2.0k.')
    expect(tight).toContain('About 200 tokens remain for this completion and later prompts (estimate).')
    expect(tight).toContain('too small for another meaningful follow-up after this completion')
    expect(tight).toContain('Finish in this reply and do not start tool work you cannot finish.')
    expect(tight).not.toContain('request')
  })

  it('names both caps, and both reasons to wrap up', () => {
    const text = budgetNotice({ maxRequests: 1, maxSessionTokens: 2000, requestsSent: 0, sessionTokens: 1000, promptTokens: 800 })
    expect(text?.startsWith(`${BUDGET_NOTICE_PREFIX}: `)).toBe(true)
    expect(text).toContain('This is request 1 of 1, so no further completions may follow.')
    expect(text).toContain('About 200 tokens remain for this completion and later prompts (estimate).')
    expect(text).toContain('This is the last allowed request, and the remaining token room is too small for another meaningful follow-up after this completion.')
    expect(text).toContain('do not start tool work you cannot finish.')
  })
})
