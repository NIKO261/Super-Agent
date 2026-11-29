import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as budget from './budget'
import { planInlineRewrite, settleInlineEdit } from './inline-rewrite'
import { retryPolicy, rewrite, rewriteMessages, type Settings } from './openai'
import { rewriteSystem } from './prompt'
import { estimateMessages, type TokenUsage } from './usage'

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

function billedUsage(prompt: number, completion: number, cached = 0): TokenUsage {
  return { promptTokens: prompt, completionTokens: completion, cachedTokens: cached, cacheKnown: true, estimated: false }
}

function errorResponse(status: number, message: string, prompt: number, completion = 0) {
  return new Response(JSON.stringify({
    error: { message },
    usage: { prompt_tokens: prompt, completion_tokens: completion },
  }), { status })
}

describe('inline rewrite retries and failed usage', () => {
  beforeEach(() => {
    retryPolicy.baseMs = 1
  })

  afterEach(() => {
    retryPolicy.baseMs = 700
  })

  it('records a billed failure as edit usage and does not replace the selection', async () => {
    const fetchMock = vi.fn().mockResolvedValue(errorResponse(402, 'payment required', 9, 1))
    vi.stubGlobal('fetch', fetchMock)
    let selectionText = selection
    const error = await rewrite(settings, file, selection, instruction, signal()).catch((caught: unknown) => caught)
    const settled = settleInlineEdit({ error, aborted: false })
    expect(settled.apply).toBe(false)
    expect(settled.showFailure).toBe(true)
    expect(settled.charge?.kind).toBe('edit')
    expect(settled.charge?.usage).toMatchObject({ promptTokens: 9, completionTokens: 1, estimated: false })
    expect(settled.charge?.seconds).toBeGreaterThan(0)
    expect(selectionText).toBe(selection)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('payment required')
  })

  it('does not invent usage for a failure the provider did not bill', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('missing', { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)
    const error = await rewrite(settings, file, selection, instruction, signal()).catch((caught: unknown) => caught)
    const settled = settleInlineEdit({ error, aborted: false })
    expect(settled).toEqual({ charge: null, apply: false, showFailure: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('records an empty reply only when the provider reported usage', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({
      choices: [{ message: { content: '  ' } }],
      usage: { prompt_tokens: 15, completion_tokens: 1 },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const error = await rewrite(settings, file, selection, instruction, signal()).catch((caught: unknown) => caught)
    const settled = settleInlineEdit({ error, aborted: false })
    expect(settled.apply).toBe(false)
    expect(settled.showFailure).toBe(true)
    expect(settled.charge?.usage).toMatchObject(billedUsage(15, 1))
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('records both a billed failure and the successful retry', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(429, 'rate limit', 10, 1))
      .mockResolvedValueOnce(Response.json({
        choices: [{ message: { content: 'export function duration(ms) {\n  return ms / 1000\n}\n' } }],
        usage: { prompt_tokens: 8, completion_tokens: 5 },
      }))
    vi.stubGlobal('fetch', fetchMock)
    const planned = plan({ maxSessionTokens: 0, maxRequests: 1, requestsSent: 9 })
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    const result = await planned.run(settings, signal())
    const settled = settleInlineEdit({ result, aborted: false })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.text).toContain('ms / 1000')
    expect(result.usage).toMatchObject(billedUsage(18, 6))
    expect(result.billed).toEqual(result.usage)
    expect(settled.apply).toBe(true)
    expect(settled.showFailure).toBe(false)
    expect(settled.charge).toEqual({ usage: result.usage, seconds: result.seconds, kind: 'edit' })
  })

  it('counts a billed failure toward the next rewrite cap and still ignores the request cap', async () => {
    const fetchMock = vi.fn().mockResolvedValue(errorResponse(402, 'payment required', 40, 5))
    vi.stubGlobal('fetch', fetchMock)
    const error = await rewrite(settings, file, selection, instruction, signal()).catch((caught: unknown) => caught)
    const settled = settleInlineEdit({ error, aborted: false })
    expect(settled.charge?.kind).toBe('edit')
    const spent = (settled.charge?.usage.promptTokens ?? 0) + (settled.charge?.usage.completionTokens ?? 0)
    expect(spent).toBe(45)
    const next = nextPromptTokens()
    const blocked = plan({ maxSessionTokens: spent, sessionTokens: spent, maxRequests: 1, requestsSent: 5 })
    expect(blocked.ok).toBe(false)
    if (blocked.ok) return
    expect(blocked.selection).toBe(selection)
    expect(blocked.status).toBe(budget.budgetStartMessage(
      { ok: false, requests: false, tokens: true },
      { maxSessionTokens: spent },
      spent,
      next,
    ))
    expect(blocked.status).toContain('到达上限')
    expect(blocked.status).toContain('没有发送')
    expect(blocked.status).not.toContain('继续')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(plan({ maxSessionTokens: spent + next + 1, sessionTokens: spent, maxRequests: 1, requestsSent: 9 }).ok).toBe(true)
  })

  it('records usage from a finished attempt when the retry is aborted, and does not apply', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (fetchMock.mock.calls.length === 1) return errorResponse(429, 'rate limit', 6, 2)
      controller.abort()
      throw new DOMException('aborted', 'AbortError')
    })
    vi.stubGlobal('fetch', fetchMock)
    let selectionText = selection
    const error = await rewrite(settings, file, selection, instruction, controller.signal).catch((caught: unknown) => caught)
    const settled = settleInlineEdit({ error, aborted: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(settled.apply).toBe(false)
    expect(settled.showFailure).toBe(false)
    expect(settled.charge?.kind).toBe('edit')
    expect(settled.charge?.usage).toMatchObject(billedUsage(6, 2))
    expect(selectionText).toBe(selection)
  })

  it('does not fetch again when the caller aborts during the retry wait', async () => {
    retryPolicy.baseMs = 300
    const controller = new AbortController()
    const fetchMock = vi.fn().mockImplementation(async () => {
      if (fetchMock.mock.calls.length === 1) {
        setTimeout(() => controller.abort(), 20)
        return errorResponse(500, 'unavailable', 4, 1)
      }
      return Response.json({ choices: [{ message: { content: 'should-not-apply' } }] })
    })
    vi.stubGlobal('fetch', fetchMock)
    const error = await rewrite(settings, file, selection, instruction, controller.signal).catch((caught: unknown) => caught)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(controller.signal.aborted).toBe(true)
    const settled = settleInlineEdit({ error, aborted: true })
    expect(settled.apply).toBe(false)
    expect(settled.showFailure).toBe(false)
    expect(settled.charge?.usage).toMatchObject(billedUsage(4, 1))
    expect(settled.charge?.kind).toBe('edit')
  })

  it('does not record an abort that never finished an attempt', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockImplementation(async () => {
      controller.abort()
      throw new DOMException('aborted', 'AbortError')
    })
    vi.stubGlobal('fetch', fetchMock)
    const error = await rewrite(settings, file, selection, instruction, controller.signal).catch((caught: unknown) => caught)
    expect(settleInlineEdit({ error, aborted: true })).toEqual({ charge: null, apply: false, showFailure: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('records a finished rewrite after success, and only the billed part if that success is aborted', () => {
    const estimated: TokenUsage = {
      promptTokens: 30,
      completionTokens: 4,
      cachedTokens: 0,
      cacheKnown: false,
      estimated: true,
    }
    const billed = billedUsage(12, 0, 1)
    const result = { text: 'return ms / 1000', usage: estimated, seconds: 0.4, billed }
    expect(settleInlineEdit({ result, aborted: false })).toEqual({
      charge: { usage: estimated, seconds: 0.4, kind: 'edit' },
      apply: true,
      showFailure: false,
    })
    const aborted = settleInlineEdit({ result, aborted: true })
    expect(aborted.apply).toBe(false)
    expect(aborted.showFailure).toBe(false)
    expect(aborted.charge).toEqual({ usage: billed, seconds: 0.4, kind: 'edit' })
    const estimateOnly = { text: 'return ms / 1000', usage: estimated, seconds: 0.2, billed: null }
    expect(settleInlineEdit({ result: estimateOnly, aborted: true })).toEqual({
      charge: null,
      apply: false,
      showFailure: false,
    })
  })
})
