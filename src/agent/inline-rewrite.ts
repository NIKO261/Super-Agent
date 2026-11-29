import { budgetStartMessage, checkBudget } from './budget'
import { reportedRewriteUsage, rewrite, rewriteMessages, type RewriteResult, type Settings } from './openai'
import { estimateMessages, type TokenUsage } from './usage'

export type InlineRewriteBudgetInput = {
  /** Session prompt + completion cap. Empty, 0, or unset means no limit. */
  maxSessionTokens?: number
  /**
   * Chat completions allowed in one agent turn.
   * Accepted so a settings object can be passed through, and not applied:
   * this cap is only for agent chat, and must not block an inline rewrite.
   */
  maxRequests?: number
  /** Completions already sent in the current agent turn. Ignored for the same reason. */
  requestsSent?: number
  /** Prompt + completion tokens already counted for the session. */
  sessionTokens: number
  file: string
  selection: string
  instruction: string
}

export type InlineRewritePlan =
  | {
      ok: false
      /** Same characters the caller selected. Nothing was rewritten. */
      selection: string
      nextPromptTokens: number
      status: string
    }
  | {
      ok: true
      nextPromptTokens: number
      run: (settings: Settings, signal: AbortSignal) => Promise<RewriteResult>
    }

/**
 * Decide whether Ctrl+K may call the model.
 * The estimate is `estimateMessages` of the payload `rewrite` already builds.
 * A request cap is not forwarded. A block returns before `rewrite`, with the selection unchanged.
 */
export function planInlineRewrite(input: InlineRewriteBudgetInput): InlineRewritePlan {
  const nextPromptTokens = estimateMessages(rewriteMessages(input.file, input.selection, input.instruction))
  const limits = { maxSessionTokens: input.maxSessionTokens }
  const decision = checkBudget({
    maxSessionTokens: input.maxSessionTokens,
    requestsSent: 0,
    sessionTokens: input.sessionTokens,
    nextPromptTokens,
  })
  if (!decision.ok) {
    return {
      ok: false,
      selection: input.selection,
      nextPromptTokens,
      status: budgetStartMessage(decision, limits, input.sessionTokens, nextPromptTokens),
    }
  }
  return {
    ok: true,
    nextPromptTokens,
    run: (settings, signal) => rewrite(settings, input.file, input.selection, input.instruction, signal),
  }
}

export type InlineEditCharge = {
  usage: TokenUsage
  seconds: number
  kind: 'edit'
}

export type InlineEditSettlement = {
  /** Pass to `recordUsage` when set. Absent when nothing was billed. */
  charge: InlineEditCharge | null
  /** True only after a rewrite that returned text and was not aborted. */
  apply: boolean
  /** True for a final failure that was not an abort. The inline box stays open. */
  showFailure: boolean
}

/**
 * What `submitInline` does with a finished or failed rewrite.
 * Success records the combined usage, and the caller then applies the replacement.
 * Failure and abort record provider usage from attempts that reported it.
 * A failed attempt with no provider usage is not estimated, and an abort with none records nothing.
 */
export function settleInlineEdit(input: {
  aborted: boolean
  result?: RewriteResult
  error?: unknown
}): InlineEditSettlement {
  if (input.result && !input.aborted) {
    return {
      charge: { usage: input.result.usage, seconds: input.result.seconds, kind: 'edit' },
      apply: true,
      showFailure: false,
    }
  }
  if (input.result) {
    return {
      charge: input.result.billed
        ? { usage: input.result.billed, seconds: input.result.seconds, kind: 'edit' }
        : null,
      apply: false,
      showFailure: false,
    }
  }
  const spent = input.error ? reportedRewriteUsage(input.error) : null
  return {
    charge: spent ? { usage: spent.usage, seconds: spent.seconds, kind: 'edit' } : null,
    apply: false,
    showFailure: !input.aborted,
  }
}
