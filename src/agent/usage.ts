import { catalogModel } from './catalog'

export type TextPart = { type: 'text'; text: string }
export type ImagePart = { type: 'image_url'; image_url: { url: string } }
export type ContentPart = TextPart | ImagePart

export type TokenUsage = {
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  cacheKnown: boolean
  estimated: boolean
}

export type SessionUsage = {
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  cachePromptTokens: number
  tokensPerSecond: number
  lastPromptTokens: number
}

export type RemoteModel = {
  id: string
  contextWindow?: number
}

type CountedMessage = {
  role: string
  content?: string | ContentPart[] | null
  tool_calls?: { function: { name: string; arguments: string } }[]
}

/** A picture is a few thousand tokens at most, never the length of its base64. */
const IMAGE_TOKENS = 1100

export const emptyUsage: SessionUsage = {
  promptTokens: 0,
  completionTokens: 0,
  cachedTokens: 0,
  cachePromptTokens: 0,
  tokensPerSecond: 0,
  lastPromptTokens: 0,
}

const KNOWN_CONTEXT: [RegExp, number][] = [
  [/qwen2\.5-coder/i, 32768],
  [/qwen2\.5/i, 32768],
  [/gpt-4\.1/i, 1_047_576],
  [/gpt-4o/i, 128_000],
  [/gpt-4-turbo/i, 128_000],
  [/(^|[/-])o[134](-|$)/i, 200_000],
  [/claude/i, 200_000],
  [/gpt-[56]/i, 400_000],
  [/deepseek-v[4-9]/i, 1_000_000],
  [/deepseek-r1/i, 65_536],
  [/deepseek/i, 65_536],
  [/kimi-k2\.[5-9]/i, 256_000],
  [/kimi-k[3-9]/i, 1_000_000],
  [/glm-5/i, 200_000],
  [/minimax/i, 200_000],
  [/gemini-1\.5/i, 1_000_000],
]

export function suggestContext(modelId: string): number | undefined {
  const known = catalogModel(modelId)
  if (known) return known.contextWindow
  for (const [pattern, size] of KNOWN_CONTEXT) {
    if (pattern.test(modelId)) return size
  }
  return undefined
}

export function promptBudget(contextWindow: number): number {
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 32_768
  const reserve = Math.min(4096, Math.round(window * 0.2))
  return Math.max(1024, window - reserve)
}

/**
 * Share of the context window held back when a send is rejected for overflowing
 * the model context. Larger than the usual 20% (which is also capped at 4096).
 */
export const OVERFLOW_PROMPT_RESERVE = 0.45

/**
 * Prompt budget for the one tighter retry after a context-overflow rejection.
 * About 45% of the window stays reserved, and the result stays under the usual
 * `promptBudget`. A normal window still leaves at least 1024 tokens. A window
 * so small that the 1024 floor would erase the difference keeps one token of
 * slack under the usual budget.
 */
export function overflowPromptBudget(contextWindow: number): number {
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 32_768
  const ordinary = promptBudget(window)
  const reserve = Math.round(window * OVERFLOW_PROMPT_RESERVE)
  const tight = Math.max(1024, window - reserve)
  if (tight < ordinary) return tight
  return Math.max(1, ordinary - 1)
}

export function estimateText(text: string): number {
  let tokens = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code > 0xffff) tokens += 2
    else if (code > 255) tokens += 1
    else tokens += 0.25
  }
  return Math.ceil(tokens)
}

export function estimateMessages(messages: CountedMessage[]): number {
  let total = 0
  for (const message of messages) {
    total += 4 + estimateText(messageText(message.content)) + imageParts(message.content) * IMAGE_TOKENS
    for (const call of message.tool_calls ?? []) {
      total += estimateText(call.function.name) + estimateText(call.function.arguments)
    }
  }
  return total
}

/** Options for one `fitMessages` pass. Ordinary fits omit this. */
export type FitMessagesOptions = {
  /**
   * Leave image groups from before the latest user turn unpinned, so a tight
   * budget can drop them the same way it drops older text. The latest user
   * turn's pictures stay pinned, and the newest group is still always kept.
   * Set only for the context-overflow retry.
   */
  unpinHistoricalImages?: boolean
}

export function fitMessages<T extends CountedMessage>(messages: T[], budget: number, options?: FitMessagesOptions): T[] {
  const limit = Math.max(1, budget)
  const system = messages.filter((message) => message.role === 'system')
  const groups = groupMessages(messages.filter((message) => message.role !== 'system'))
  const kept: Array<T[] | undefined> = new Array(groups.length)
  let used = estimateMessages(system)
  const unpinHistoricalImages = options?.unpinHistoricalImages === true
  const pinnedUser = unpinHistoricalImages ? latestUserGroupIndex(groups) : -1
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]
    if (!group?.some((message) => imageParts(message.content) > 0)) continue
    if (unpinHistoricalImages && index !== pinnedUser) continue
    kept[index] = group
    used += estimateMessages(group)
  }
  // The newest group stays even when it is over budget. Image groups stay too, so a later
  // tool round cannot drop the picture just because its base64 looks expensive.
  // The overflow retry leaves earlier image groups unpinned. The latest user turn's
  // pictures stay pinned, and this newest-group rule still keeps that group's images.
  // A too-long latest user text is excerpted by the overflow payload before this fit.
  // Earlier user text over its tighter overflow keep cap is excerpted the same way.
  // Oversized tool-call arguments, in the latest group and in earlier groups,
  // are excerpted the same way, before this fit. Earlier assistant message
  // content over its overflow keep cap is excerpted the same way. The latest
  // assistant message is left whole.
  let held = false
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    if (kept[index]) {
      held = true
      continue
    }
    const group = groups[index] ?? []
    const cost = estimateMessages(group)
    if (held && used + cost > limit) break
    kept[index] = group
    used += cost
    held = true
  }
  return [...system, ...kept.filter((group): group is T[] => group != null).flat()]
}

export function parseUsage(body: unknown): TokenUsage | null {
  if (!body || typeof body !== 'object') return null
  const usage = (body as { usage?: unknown }).usage
  if (!usage || typeof usage !== 'object') return null
  const row = usage as Record<string, unknown>
  const prompt = numberOf(row.prompt_tokens) ?? numberOf(row.input_tokens)
  const completion = numberOf(row.completion_tokens) ?? numberOf(row.output_tokens)
  if (prompt == null && completion == null) return null
  const details = row.prompt_tokens_details
  const detailCached = details && typeof details === 'object' ? numberOf((details as Record<string, unknown>).cached_tokens) : null
  const cached = detailCached ?? numberOf(row.prompt_cache_hit_tokens) ?? numberOf(row.cache_read_input_tokens) ?? 0
  const promptTokens = prompt ?? 0
  const completionTokens = completion ?? 0
  if (promptTokens === 0 && completionTokens === 0) return null
  return { promptTokens, completionTokens, cachedTokens: cached, cacheKnown: true, estimated: false }
}

export function estimateUsage(messages: CountedMessage[], content: string, toolArguments = ''): TokenUsage {
  return {
    promptTokens: estimateMessages(messages),
    completionTokens: estimateText(content) + estimateText(toolArguments),
    cachedTokens: 0,
    cacheKnown: false,
    estimated: true,
  }
}

export function mergeUsage(previous: SessionUsage, usage: TokenUsage, seconds: number, kind: 'agent' | 'edit'): SessionUsage {
  const rate = usage.completionTokens > 0 && seconds > 0 ? usage.completionTokens / seconds : 0
  return {
    promptTokens: previous.promptTokens + usage.promptTokens,
    completionTokens: previous.completionTokens + usage.completionTokens,
    cachedTokens: previous.cachedTokens + (usage.cacheKnown ? usage.cachedTokens : 0),
    cachePromptTokens: previous.cachePromptTokens + (usage.cacheKnown ? usage.promptTokens : 0),
    tokensPerSecond: rate > 0 ? rate : previous.tokensPerSecond,
    lastPromptTokens: kind === 'agent' ? usage.promptTokens : previous.lastPromptTokens,
  }
}

export function readModels(body: unknown): RemoteModel[] {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const raw = Array.isArray(body) ? body : record.data ?? record.models
  if (!Array.isArray(raw)) return []
  const models: RemoteModel[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const id = typeof row.id === 'string' ? row.id : typeof row.name === 'string' ? row.name : ''
    if (!id) continue
    // Gateways such as Command Code also list models that only speak another protocol (e.g. Anthropic /messages).
    // Offering them would just produce a request error, so only keep chat-completions models.
    const endpoints = Array.isArray(row.supported_endpoints) ? row.supported_endpoints : null
    if (endpoints && endpoints.length > 0 && !endpoints.includes('/chat/completions') && !endpoints.includes('chat/completions')) continue
    const provider = row.top_provider && typeof row.top_provider === 'object' ? (row.top_provider as Record<string, unknown>) : {}
    const context = numberOf(row.context_length) ?? numberOf(row.context_window) ?? numberOf(row.max_model_len) ?? numberOf(row.max_context_length) ?? numberOf(provider.context_length)
    models.push(context ? { id, contextWindow: context } : { id })
  }
  return models
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value < 1000) return String(Math.round(value))
  if (value % 1024 === 0) {
    const kib = value / 1024
    return `${Number.isInteger(kib) ? kib : kib.toFixed(1)}k`
  }
  if (value < 1_000_000) {
    const thousands = value / 1000
    return `${thousands < 10 ? thousands.toFixed(1) : Math.round(thousands)}k`
  }
  const millions = value / 1_000_000
  return `${millions < 10 ? millions.toFixed(1) : Math.round(millions)}m`
}

export function formatRate(value: number): string {
  if (!Number.isFinite(value) || value < 0.05) return '—'
  if (value < 10) return value.toFixed(1)
  return String(Math.round(value))
}

export function formatPercent(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%`
}

function messageText(content: CountedMessage['content']): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
}

function imageParts(content: CountedMessage['content']): number {
  if (!Array.isArray(content)) return 0
  return content.filter((part) => part.type === 'image_url' && part.image_url.url).length
}

function latestUserGroupIndex<T extends CountedMessage>(groups: readonly (readonly T[])[]): number {
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    if (groups[index]?.some((message) => message.role === 'user')) return index
  }
  return -1
}

function groupMessages<T extends CountedMessage>(messages: T[]): T[][] {
  const groups: T[][] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message) continue
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const group = [message]
      while (messages[index + 1]?.role === 'tool') {
        index += 1
        const tool = messages[index]
        if (tool) group.push(tool)
      }
      groups.push(group)
      continue
    }
    groups.push([message])
  }
  return groups
}

function numberOf(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.round(value)
}
