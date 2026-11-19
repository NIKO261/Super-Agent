import { formatTokens } from './usage'

export type BudgetLimits = {
  /** Chat completions allowed in one user turn. Empty, 0, or unset means no limit. */
  maxRequests?: number
  /** Session prompt + completion tokens. Empty, 0, or unset means no limit. */
  maxSessionTokens?: number
}

export type BudgetCheckInput = BudgetLimits & {
  /** Completions already sent in this user turn. The next call would be one more. */
  requestsSent: number
  /** Prompt + completion tokens already counted for the session. */
  sessionTokens: number
  /** Estimated tokens of the next fitted prompt. */
  nextPromptTokens: number
}

export type BudgetBlock = {
  ok: false
  requests: boolean
  tokens: boolean
}

export type BudgetDecision = { ok: true } | BudgetBlock

/** A positive finite limit counts. Zero, empty, and anything else mean unlimited. */
export function activeLimit(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  return Math.floor(value)
}

/**
 * Block when this turn has already used its request allowance, or when the
 * session total plus this prompt's estimate would meet or pass the token budget.
 * Meeting the limit blocks: the next call is not sent in order to land exactly on it.
 */
export function checkBudget(input: BudgetCheckInput): BudgetDecision {
  const maxRequests = activeLimit(input.maxRequests)
  const maxTokens = activeLimit(input.maxSessionTokens)
  const requests = maxRequests != null && finite(input.requestsSent) >= maxRequests
  const projected = finite(input.sessionTokens) + Math.max(0, finite(input.nextPromptTokens))
  const tokens = maxTokens != null && projected >= maxTokens
  if (!requests && !tokens) return { ok: true }
  return { ok: false, requests, tokens }
}

export function budgetStopMessage(block: BudgetBlock, limits: BudgetLimits): string {
  const requestLimit = activeLimit(limits.maxRequests)
  const tokenLimit = activeLimit(limits.maxSessionTokens)
  const bits: string[] = []
  if (block.requests && requestLimit != null) bits.push(`单轮请求已到上限 ${requestLimit} 次`)
  if (block.tokens && tokenLimit != null) bits.push(`本会话估计 token 已到上限 ${formatTokens(tokenLimit)}`)
  const why = bits.length ? bits.join('，') : '已到预算上限'
  return `${why}，暂停。已完成的修改都保留着。可以在设置里调高上限，或新开一个对话。这是估计，不会自己再请求。`
}

export function budgetStartMessage(block: BudgetBlock, limits: BudgetLimits, sessionTokens: number, nextPromptTokens: number): string {
  const tokenLimit = activeLimit(limits.maxSessionTokens)
  if (block.tokens && tokenLimit != null) {
    const used = formatTokens(Math.max(0, finite(sessionTokens)))
    const cap = formatTokens(tokenLimit)
    if (finite(sessionTokens) >= tokenLimit) {
      return `本会话估计 token 已用 ${used}，到达上限 ${cap}。没有发送。可以在设置里调高上限，或新开一个对话。`
    }
    const next = formatTokens(Math.max(0, finite(nextPromptTokens)))
    return `本会话估计 token 已用 ${used}，这一条约 ${next}，会达到上限 ${cap}。没有发送。可以在设置里调高上限，或新开一个对话。`
  }
  const requestLimit = activeLimit(limits.maxRequests)
  if (block.requests && requestLimit != null) {
    return `单轮请求上限是 ${requestLimit} 次，没有发送。可以在设置里调高上限。`
  }
  return '已到预算上限，没有发送。可以在设置里调高上限，或新开一个对话。'
}

function finite(value: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}
