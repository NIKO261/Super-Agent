import { afterEach, describe, expect, it, vi } from 'vitest'
import * as budget from './budget'
import { planInlineRewrite } from './inline-rewrite'
import { rewriteMessages, type Settings } from './openai'
import { rewriteSystem } from './prompt'
import { estimateMessages } from './usage'

const settings: Settings = { baseUrl: 'http://model.test/v1', model: 'm', apiKey: 'k', maxRequests: 1 }
const signal = () => new AbortController().signal
const file = 'src/duration.js'
const selection = 'export function duration(ms) {\n  return ms\n}\n'
const instruction = 'return seconds'

function nextPromptTokens(): number {
  return estimateMessages(rewriteMessages(file, selection, instruction))
}

function plan(extra: Partial<Parameters<typeof planInlineRewrite>[0]> = {}) {
  return planInlineRewrite({ file, selection, instruction, sessionTokens: 0, ...extra })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('inline rewrite budget', () => {
  it('estimates the exact rewrite payload', () => {
    const planned = plan({ maxSessionTokens: 1_000_000 })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    const messages = rewriteMessages(file, selection, instruction)
    expect(planned.nextPromptTokens).toBe(estimateMessages(messages))
    expect(planned.nextPromptTokens).toBeGreaterThan(0)
    expect(messages).toEqual([
      { role: 'system', content: rewriteSystem(file, instruction) },
      { role: 'user', content: `File: ${file}\nInstruction: ${instruction}\nSelection:\n${selection}` },
    ])
  })

  it('blocks when the session is already at or over the cap', () => {
    const next = nextPromptTokens()
    const cap = next + 40
    const atCap = plan({ maxSessionTokens: cap, sessionTokens: cap, maxRequests: 1, requestsSent: 0 })
    const over = plan({ maxSessionTokens: cap, sessionTokens: cap + 15 })
    expect(atCap.ok).toBe(false)
    expect(over.ok).toBe(false)
    if (atCap.ok || over.ok) return
    expect(atCap.selection).toBe(selection)
    expect(over.selection).toBe(selection)
    expect(atCap.status).toBe(budget.budgetStartMessage({ ok: false, requests: false, tokens: true }, { maxSessionTokens: cap }, cap, next))
    expect(atCap.status).toContain('到达上限')
    expect(atCap.status).toContain('没有发送')
    expect(atCap.status).not.toContain('继续')
    expect(atCap.status).not.toContain(budget.BUDGET_STOP_SUFFIX)
    expect(over.status).toContain('到达上限')
    expect(over.status).not.toContain('继续')
  })

  it('blocks when usage is under the cap but this prompt would meet or pass it', () => {
    const next = nextPromptTokens()
    const cap = next + 40
    const meet = plan({ maxSessionTokens: cap, sessionTokens: 40 })
    const pass = plan({ maxSessionTokens: cap, sessionTokens: 41 })
    const exactFromZero = plan({ maxSessionTokens: next, sessionTokens: 0 })
    expect(meet.ok).toBe(false)
    expect(pass.ok).toBe(false)
    expect(exactFromZero.ok).toBe(false)
    if (meet.ok || pass.ok || exactFromZero.ok) return
    expect(meet.selection).toBe(selection)
    expect(meet.nextPromptTokens).toBe(next)
    expect(meet.status).toBe(budget.budgetStartMessage({ ok: false, requests: false, tokens: true }, { maxSessionTokens: cap }, 40, next))
    expect(meet.status).toContain('会达到上限')
    expect(meet.status).toContain('没有发送')
    expect(meet.status).not.toContain('继续')
    expect(meet.status).not.toContain(budget.BUDGET_STOP_SUFFIX)
    expect(exactFromZero.status).toContain('会达到上限')
  })

  it('allows a rewrite whose estimate stays under the cap', () => {
    const next = nextPromptTokens()
    expect(plan({ maxSessionTokens: next + 1, sessionTokens: 0 }).ok).toBe(true)
    expect(plan({ maxSessionTokens: next + 40, sessionTokens: 39 }).ok).toBe(true)
  })

  it('sends when no session token cap is set', () => {
    const heavy = { sessionTokens: 9_000_000, maxRequests: 1, requestsSent: 4 }
    expect(plan(heavy).ok).toBe(true)
    expect(plan({ ...heavy, maxSessionTokens: 0 }).ok).toBe(true)
    expect(plan({ ...heavy, maxSessionTokens: undefined }).ok).toBe(true)
  })

  it('does not let the per-turn request cap block a rewrite', () => {
    const next = nextPromptTokens()
    const spy = vi.spyOn(budget, 'checkBudget')
    const planned = plan({
      maxRequests: 1,
      requestsSent: 8,
      maxSessionTokens: next + 1,
      sessionTokens: 0,
    })
    expect(planned.ok).toBe(true)
    expect(spy).toHaveBeenCalled()
    const input = spy.mock.calls[0]?.[0]
    expect(input?.maxRequests).toBeUndefined()
    expect(input?.requestsSent).toBe(0)
    expect(input?.maxSessionTokens).toBe(next + 1)
    expect(input?.sessionTokens).toBe(0)
    expect(input?.nextPromptTokens).toBe(next)
  })

  it('does not call fetch and leaves the selection unchanged when the cap blocks', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const next = nextPromptTokens()
    const planned = plan({ maxSessionTokens: next, sessionTokens: 0, maxRequests: 1, requestsSent: 3 })
    expect(planned.ok).toBe(false)
    if (planned.ok) await planned.run(settings, signal())
    expect(fetchMock).not.toHaveBeenCalled()
    if (!planned.ok) {
      expect(planned.selection).toBe(selection)
      expect(planned.status).not.toContain('继续')
      expect(planned.status).not.toContain(budget.BUDGET_STOP_SUFFIX)
    }
  })

  it('calls rewrite when the estimate stays under the cap', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      choices: [{ message: { content: 'export function duration(ms) {\n  return ms / 1000\n}\n' } }],
      usage: { prompt_tokens: 12, completion_tokens: 8 },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const next = nextPromptTokens()
    const planned = plan({ maxSessionTokens: next + 1, sessionTokens: 0, maxRequests: 1, requestsSent: 9 })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    const result = await planned.run(settings, signal())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { messages: unknown }
    expect(body.messages).toEqual(rewriteMessages(file, selection, instruction))
    expect(result.text).toContain('ms / 1000')
    expect(result.usage.promptTokens).toBe(12)
  })

  it('still refuses an empty reply, so there is no replacement to apply', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: '  ' } }] })))
    const planned = plan({ maxSessionTokens: 0, sessionTokens: 80 })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    await expect(planned.run(settings, signal())).rejects.toThrow(/empty/)
  })
})
