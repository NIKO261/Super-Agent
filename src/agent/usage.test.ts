import { describe, expect, it } from 'vitest'
import { estimateMessages, estimateUsage, fitMessages, formatPercent, formatTokens, mergeUsage, overflowPromptBudget, parseUsage, OVERFLOW_PROMPT_RESERVE, promptBudget, readModels, emptyUsage } from './usage'
import type { OaiMessage } from './openai'

describe('usage', () => {
  it('reads provider usage, including cache fields', () => {
    expect(parseUsage({
      usage: {
        prompt_tokens: 200,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 150 },
      },
    })).toMatchObject({ promptTokens: 200, completionTokens: 40, cachedTokens: 150, cacheKnown: true, estimated: false })
    expect(parseUsage({ usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 8 } })?.cachedTokens).toBe(8)
    expect(parseUsage({ usage: {} })).toBeNull()
  })

  it('drops old turns but keeps a tool call together with its results', () => {
    const messages: OaiMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'old '.repeat(400) },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'ax', arguments: '{"script":"ls"}' } }] },
      { role: 'tool', tool_call_id: 'c', content: 'd src' },
      { role: 'user', content: 'now' },
    ]
    const fitted = fitMessages(messages, 16)
    expect(fitted.map((message) => message.role)).toEqual(['system', 'user'])
    expect(fitted.at(-1)?.content).toBe('now')
    const withTool = fitMessages(messages, 80)
    expect(withTool.map((message) => message.role)).toEqual(['system', 'assistant', 'tool', 'user'])
    const wide = fitMessages(messages, 100_000)
    expect(wide.filter((message) => message.role === 'tool')).toHaveLength(1)
    expect(wide.some((message) => message.role === 'assistant')).toBe(true)
  })

  it('merges a real response into the session and leaves cache unknown for an estimate', () => {
    const first = mergeUsage(emptyUsage, { promptTokens: 100, completionTokens: 20, cachedTokens: 40, cacheKnown: true, estimated: false }, 2, 'agent')
    expect(first.tokensPerSecond).toBe(10)
    expect(first.lastPromptTokens).toBe(100)
    const second = mergeUsage(first, estimateUsage([{ role: 'user', content: 'hi' }], 'ok'), 1, 'edit')
    expect(second.cachePromptTokens).toBe(100)
    expect(second.cachedTokens).toBe(40)
    expect(second.lastPromptTokens).toBe(100)
    expect(second.promptTokens).toBeGreaterThan(100)
    expect(formatTokens(32768)).toBe('32k')
    expect(formatTokens(8192)).toBe('8k')
    expect(formatTokens(200_000)).toBe('200k')
    expect(formatPercent(second.cachedTokens / second.cachePromptTokens)).toBe('40%')
    expect(formatPercent(null)).toBe('—')
  })

  it('reads context length from model listings', () => {
    const models = readModels({
      data: [
        { id: 'qwen2.5-coder:7b' },
        { id: 'openai/gpt-4.1', context_length: 1_047_576 },
        { id: 'local', top_provider: { context_length: 8192 } },
      ],
    })
    expect(models.map((model) => model.contextWindow ?? 0)).toEqual([0, 1_047_576, 8192])
  })

  it('keeps a 1M window open and does not price an image as its base64', () => {
    expect(promptBudget(1_000_000)).toBe(995_904)
    expect(promptBudget(32_768)).toBe(28_672)
    expect(OVERFLOW_PROMPT_RESERVE).toBeGreaterThanOrEqual(0.4)
    expect(OVERFLOW_PROMPT_RESERVE).toBeLessThanOrEqual(0.5)
    expect(overflowPromptBudget(32_768)).toBe(32_768 - Math.round(32_768 * OVERFLOW_PROMPT_RESERVE))
    expect(overflowPromptBudget(1_000_000)).toBe(1_000_000 - Math.round(1_000_000 * OVERFLOW_PROMPT_RESERVE))
    expect(overflowPromptBudget(32_768)).toBeLessThan(promptBudget(32_768))
    expect(overflowPromptBudget(1_000_000)).toBeGreaterThanOrEqual(1024)
    expect(overflowPromptBudget(8192)).toBeLessThan(promptBudget(8192))
    expect(overflowPromptBudget(1024)).toBeLessThan(promptBudget(1024))
    expect(overflowPromptBudget(1024)).toBeGreaterThanOrEqual(1)
    expect(overflowPromptBudget(0)).toBe(overflowPromptBudget(32_768))
    const bulky = { role: 'user' as const, content: 'a'.repeat(200_000) }
    const picture = 'data:image/png;base64,' + 'a'.repeat(400_000)
    const image = {
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: '看图' },
        { type: 'image_url' as const, image_url: { url: picture } },
      ],
    }
    const later = { role: 'user' as const, content: '继续' }
    const messages = [{ role: 'system' as const, content: 'sys' }, bulky, image, later]
    expect(estimateMessages([image])).toBeLessThan(5_000)
    const wide = fitMessages(messages, promptBudget(1_000_000))
    expect(wide.map((message) => message.role)).toEqual(['system', 'user', 'user', 'user'])
    expect(wide[2]?.content).toEqual(image.content)
    const narrow = fitMessages(messages, promptBudget(32_768))
    expect(narrow.some((message) => message.content === bulky.content)).toBe(false)
    expect(narrow.some((message) => message.content === image.content)).toBe(true)
    expect(narrow.at(-1)?.content).toBe('继续')
  })

  it('drops an earlier image on an unpinned fit and keeps the latest user pictures', () => {
    const earlierPicture = `data:image/png;base64,${'a'.repeat(80)}`
    const latestPicture = `data:image/png;base64,${'b'.repeat(80)}`
    const earlier = picture('旧图', earlierPicture)
    const latest = picture('新图', latestPicture)
    const middle = { role: 'user' as const, content: '中'.repeat(4_000) }
    const call = {
      role: 'assistant' as const,
      content: null,
      tool_calls: [{ id: 'c', type: 'function' as const, function: { name: 'ax', arguments: '{"script":"pwd"}' } }],
    }
    const tool = { role: 'tool' as const, tool_call_id: 'c', content: 'd src' }
    const messages = [{ role: 'system' as const, content: 'sys' }, earlier, middle, latest, call, tool]
    const budget = estimateMessages([{ role: 'system', content: 'sys' }, latest]) + 8

    const ordinary = fitMessages(messages, budget)
    expect(ordinary).toContain(earlier)
    expect(ordinary).toContain(latest)
    expect(ordinary).toContain(tool)
    expect(ordinary.some((message) => message.content === middle.content)).toBe(false)

    const unpinned = fitMessages(messages, budget, { unpinHistoricalImages: true })
    expect(unpinned).not.toContain(earlier)
    expect(unpinned.some((message) => JSON.stringify(message.content).includes(earlierPicture))).toBe(false)
    expect(unpinned).toContain(latest)
    expect(unpinned).toContain(tool)
    expect(unpinned.at(-1)).toBe(tool)
    expect(JSON.stringify(messages)).toContain(earlierPicture)

    const roomy = fitMessages(messages, 100_000, { unpinHistoricalImages: true })
    expect(roomy).toContain(earlier)
    expect(roomy).toContain(latest)
  })

  it('keeps a huge latest tool-call arguments string whole', () => {
    const args = 'A'.repeat(20_000)
    const earlierArgs = 'B'.repeat(8_000)
    const earlier = {
      role: 'assistant' as const,
      content: null,
      tool_calls: [{ id: 'old', type: 'function' as const, function: { name: 'write', arguments: earlierArgs } }],
    }
    const earlierTool = { role: 'tool' as const, tool_call_id: 'old', content: 'old' }
    const latest = {
      role: 'assistant' as const,
      content: 'wrote it',
      tool_calls: [{ id: 'new', type: 'function' as const, function: { name: 'ax', arguments: args } }],
    }
    const latestTool = { role: 'tool' as const, tool_call_id: 'new', content: 'ok' }
    const messages = [{ role: 'system' as const, content: 'sys' }, earlier, earlierTool, latest, latestTool]
    const fitted = fitMessages(messages, 16)
    expect(fitted.at(-2)).toBe(latest)
    expect(fitted.at(-1)).toBe(latestTool)
    expect(fitted.at(-2)?.tool_calls?.[0]?.function.arguments).toBe(args)
    expect(fitted.at(-2)?.tool_calls?.[0]?.id).toBe('new')
    expect(fitted.at(-2)?.tool_calls?.[0]?.function.name).toBe('ax')
    expect(fitted.some((message) => message.tool_calls?.[0]?.function.arguments === earlierArgs)).toBe(false)
    const wide = fitMessages(messages, promptBudget(1_000_000))
    expect(wide).toContain(earlier)
    expect(wide).toContain(latest)
    expect(wide.find((message) => message.tool_calls?.[0]?.id === 'old')?.tool_calls?.[0]?.function.arguments).toBe(earlierArgs)
    expect(wide.find((message) => message.tool_calls?.[0]?.id === 'new')?.tool_calls?.[0]?.function.arguments).toBe(args)
  })

  it('keeps a huge latest user message whole', () => {
    const huge = 'L'.repeat(20_000)
    const earlier = { role: 'user' as const, content: 'old '.repeat(400) }
    const latest = { role: 'user' as const, content: huge }
    const messages = [{ role: 'system' as const, content: 'sys' }, earlier, latest]
    const fitted = fitMessages(messages, 16)
    expect(fitted.at(-1)).toBe(latest)
    expect(fitted.at(-1)?.content).toBe(huge)
    expect(fitted.some((message) => message.content === earlier.content)).toBe(false)
    const unpinned = fitMessages(messages, 16, { unpinHistoricalImages: true })
    expect(unpinned.at(-1)).toBe(latest)
    expect(unpinned.at(-1)?.content).toBe(huge)
    const wide = fitMessages(messages, promptBudget(1_000_000))
    expect(wide).toContain(earlier)
    expect(wide).toContain(latest)
    expect(wide.at(-1)?.content).toBe(huge)
  })
})

function picture(text: string, url: string): OaiMessage {
  return {
    role: 'user',
    content: [
      { type: 'text', text },
      { type: 'image_url', image_url: { url } },
    ],
  }
}