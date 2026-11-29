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

/**
 * Tail of every mid-turn budget stop. The reason sits in front of it.
 * Continue strips a bubble and transcript message that end with this, so the
 * next completion does not start from an assistant note with no tool call.
 */
export const BUDGET_STOP_SUFFIX = '，暂停。已完成的修改都保留着。可以在设置里调高上限，然后在这条回复上点「继续」接着做这一轮，或新开一个对话。这是估计，不会自己再请求。'

export function budgetStopMessage(block: BudgetBlock, limits: BudgetLimits): string {
  const requestLimit = activeLimit(limits.maxRequests)
  const tokenLimit = activeLimit(limits.maxSessionTokens)
  const bits: string[] = []
  if (block.requests && requestLimit != null) bits.push(`单轮请求已到上限 ${requestLimit} 次`)
  if (block.tokens && tokenLimit != null) bits.push(`本会话估计 token 已到上限 ${formatTokens(tokenLimit)}`)
  const why = bits.length ? bits.join('，') : '已到预算上限'
  return `${why}${BUDGET_STOP_SUFFIX}`
}

const OVERFLOW_RETRY_SKIPPED = '模型拒绝了这次发送，因为上下文超出窗口。更紧的重试没有发送，因为'

/**
 * Pause when a context-overflow rejection will not be sent again on a tighter
 * fit, because that send would meet or pass the session token cap.
 * Continue strips a note that ends with `BUDGET_STOP_SUFFIX`. This stays one
 * paragraph so that strip still finds the note.
 */
export function overflowBudgetStopMessage(
  block: BudgetBlock,
  limits: BudgetLimits,
  sessionTokens: number,
  nextPromptTokens: number,
): string {
  const tokenLimit = activeLimit(limits.maxSessionTokens)
  if (block.tokens && tokenLimit != null) {
    const used = formatTokens(Math.max(0, finite(sessionTokens)))
    const cap = formatTokens(tokenLimit)
    if (finite(sessionTokens) >= tokenLimit) {
      return `${OVERFLOW_RETRY_SKIPPED}本会话估计 token 已用 ${used}，到达上限 ${cap}${BUDGET_STOP_SUFFIX}`
    }
    const next = formatTokens(Math.max(0, finite(nextPromptTokens)))
    return `${OVERFLOW_RETRY_SKIPPED}本会话估计 token 已用 ${used}，这一条约 ${next}，会达到上限 ${cap}${BUDGET_STOP_SUFFIX}`
  }
  const reason = budgetStopMessage(block, limits).slice(0, -BUDGET_STOP_SUFFIX.length)
  return `${OVERFLOW_RETRY_SKIPPED}${reason}${BUDGET_STOP_SUFFIX}`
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

/** Stable prefix for the request-only budget notice. It is not stored on the transcript. */
export const BUDGET_NOTICE_PREFIX = 'Current budget'

/**
 * Tokens that must remain after this prompt for a completion and a later prompt.
 * Below this, another tool round cannot finish, so the notice tells the model to wrap up.
 */
export const MEANINGFUL_FOLLOW_UP_TOKENS = 1024

export type RequestBudget = {
  maxRequests?: number
  maxSessionTokens?: number
  /** Completions already sent in this user turn. This attempt is the next one. */
  requestsSent?: number
  /** Prompt + completion tokens already counted for the session. */
  sessionTokens?: number
}

/**
 * English system notice for the payload that is about to be sent.
 * Null when neither cap is active. Counts are exact; token figures are local estimates.
 * `promptTokens` must be the fitted prompt including this notice.
 */
export function budgetNotice(input: RequestBudget & { promptTokens: number }): string | null {
  const requestLimit = activeLimit(input.maxRequests)
  const tokenLimit = activeLimit(input.maxSessionTokens)
  if (requestLimit == null && tokenLimit == null) return null

  const parts: string[] = []
  let lastRequest = false
  if (requestLimit != null) {
    const index = Math.max(0, Math.floor(finite(input.requestsSent))) + 1
    const follow = Math.max(0, requestLimit - index)
    lastRequest = follow === 0
    const followText = follow === 0
      ? 'no further completions may follow'
      : follow === 1
        ? '1 further completion may follow'
        : `${follow} further completions may follow`
    parts.push(`This is request ${index} of ${requestLimit}, so ${followText}.`)
  }

  let tightTokens = false
  if (tokenLimit != null) {
    const used = Math.max(0, finite(input.sessionTokens))
    const prompt = Math.max(0, finite(input.promptTokens))
    const remain = tokenLimit - used - prompt
    tightTokens = remain < MEANINGFUL_FOLLOW_UP_TOKENS
    parts.push(
      `Session tokens already used are about ${formatTokens(used)} (estimate). This prompt is about ${formatTokens(prompt)} (estimate, including this notice). The cap is ${formatTokens(tokenLimit)}. About ${formatTokens(Math.max(0, remain))} tokens remain for this completion and later prompts (estimate).`,
    )
  }

  if (lastRequest || tightTokens) {
    const why = lastRequest && tightTokens
      ? 'This is the last allowed request, and the remaining token room is too small for another meaningful follow-up after this completion.'
      : lastRequest
        ? 'This is the last allowed request.'
        : 'The remaining token room is too small for another meaningful follow-up after this completion.'
    parts.push(`${why} Finish in this reply and do not start tool work you cannot finish.`)
  }

  return `${BUDGET_NOTICE_PREFIX}: ${parts.join(' ')}`
}

function finite(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}
