import { runAx, type AxIo, type AxRun, type EditRecord } from '../ax/run'
import type { VerificationState } from '../model/verification'
import { BUDGET_STOP_SUFFIX, budgetStopMessage, checkBudget, overflowBudgetStopMessage } from './budget'
import { chat, isContextOverflowError, reportedSpentUsage, type AssistantDraft, type OaiMessage, type OaiToolCall, type Settings } from './openai'
import { fittedPayload, overflowPayloadFit, pendingTranscript, type PayloadFit } from './preview'
import { wantsFrontend, type PromptMode } from './prompt'
import { MAX_ROUNDS } from './rounds'
import { estimateMessages, estimateText, type TokenUsage } from './usage'

export { MAX_ROUNDS }

export type ToolView = {
  id: string
  script: string
  output: string
  status: 'running' | 'ok' | 'error'
  /** What this script changed. Kept in memory for diff and undo; dropped before persisting. */
  edits?: EditRecord[]
}

/** Shown when a turn stops because the model still wanted tools after `MAX_ROUNDS`. */
const ROUNDS_PAUSE_NOTE = `已连续调用 ${MAX_ROUNDS} 轮工具后暂停。已完成的修改都保留着；回复“继续”可以接着做。`

export type TurnUpdate = {
  content: string
  tools: ToolView[]
  liveRate?: number
  settled?: { usage: TokenUsage; seconds: number }
}

export type TurnResult = {
  transcript: OaiMessage[]
  content: string
  tools: ToolView[]
  edits: EditRecord[]
  /**
   * Chat completions counted for this turn, including one that failed.
   * A context-overflow rejection that is sent again on a tighter fit shares
   * this count with that retry.
   */
  requestsSent: number
  /** Set when the turn ended early. Edits already written are still listed above so they can be undone. */
  error?: unknown
  stopped?: 'aborted' | 'rounds' | 'budget'
}

export async function runTurn(options: {
  settings: Settings
  transcript: OaiMessage[]
  user: string
  signal: AbortSignal
  io: AxIo
  onUpdate: (update: TurnUpdate) => void
  /** Force a prompt. Omit to choose from the user's text. */
  mode?: PromptMode
  /** Data URLs. Included only when this model accepts images. */
  images?: readonly string[]
  /** Prompt + completion tokens already counted for this session. */
  sessionTokens?: number
  /** Evidence captured when the turn started. Used when `currentVerification` is omitted or throws. */
  verification?: VerificationState | null
  /**
   * Read immediately before each model request. A throw falls back to `verification`.
   * The notice is rebuilt for that payload and is not written into the transcript.
   */
  currentVerification?: () => VerificationState | null | undefined
  /** Dirty paths captured when the turn started. Used when `currentUnsavedPaths` is omitted or throws. */
  unsavedPaths?: readonly string[] | null
  /**
   * Read immediately before each model request. A throw falls back to `unsavedPaths`.
   * Null, undefined, or an empty list omits the notice. It is not written into the transcript.
   */
  currentUnsavedPaths?: () => readonly string[] | null | undefined
}): Promise<TurnResult> {
  const mode = options.mode ?? (wantsFrontend(options.user) ? 'frontend' : 'default')
  return resumeTurn({
    settings: options.settings,
    transcript: pendingTranscript(options.transcript, options.user, options.images, options.settings.model),
    signal: options.signal,
    io: options.io,
    onUpdate: options.onUpdate,
    mode,
    sessionTokens: options.sessionTokens,
    verification: options.verification,
    currentVerification: options.currentVerification,
    unsavedPaths: options.unsavedPaths,
    currentUnsavedPaths: options.currentUnsavedPaths,
  })
}

/**
 * Send the next completion for a turn that already failed.
 * `transcript` already has the user message and any tool calls that finished.
 * Nothing here appends a user message, and tools passed in are not run again.
 * `requestsSent` counts attempts already made in this user turn, including a failed one.
 * A context-overflow rejection that is refit once does not add a second count.
 */
export async function resumeTurn(options: {
  settings: Settings
  transcript: readonly OaiMessage[]
  signal: AbortSignal
  io: AxIo
  onUpdate: (update: TurnUpdate) => void
  mode: PromptMode
  sessionTokens?: number
  requestsSent?: number
  content?: string
  tools?: readonly ToolView[]
  /** Evidence captured when this attempt started. Used when `currentVerification` is omitted or throws. */
  verification?: VerificationState | null
  /**
   * Read immediately before each model request, including later rounds of a retry.
   * A throw falls back to `verification` and the turn continues.
   */
  currentVerification?: () => VerificationState | null | undefined
  /** Dirty paths captured when this attempt started. Used when `currentUnsavedPaths` is omitted or throws. */
  unsavedPaths?: readonly string[] | null
  /**
   * Read immediately before each model request, including later rounds of a retry or continue.
   * A throw falls back to `unsavedPaths` and the turn continues.
   */
  currentUnsavedPaths?: () => readonly string[] | null | undefined
}): Promise<TurnResult> {
  const transcript = options.transcript.slice()
  const tools: ToolView[] = (options.tools ?? []).map((tool) => ({ ...tool }))
  const edits: EditRecord[] = []
  let content = options.content ?? ''
  let finished = false
  let requestsSent = finiteTokens(options.requestsSent)
  let sessionTokens = finiteTokens(options.sessionTokens)
  const unsavedSnapshot = options.unsavedPaths?.slice()
  const result = (extra: Partial<TurnResult> = {}): TurnResult => ({ transcript, content, tools, edits, requestsSent, ...extra })
  try {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      if (options.signal.aborted) return result({ stopped: 'aborted' })
      const payloadFor = (fit?: PayloadFit | null) => fittedPayload(
        transcript,
        options.mode,
        options.settings.contextWindow,
        verificationForRequest(options.verification, options.currentVerification),
        {
          maxRequests: options.settings.maxRequests,
          maxSessionTokens: options.settings.maxSessionTokens,
          requestsSent,
          sessionTokens,
        },
        { round, maxRounds: MAX_ROUNDS },
        pathsForRequest(unsavedSnapshot, options.currentUnsavedPaths),
        fit,
      )
      const payload = payloadFor()
      const decision = checkBudget({
        maxRequests: options.settings.maxRequests,
        maxSessionTokens: options.settings.maxSessionTokens,
        requestsSent,
        sessionTokens,
        nextPromptTokens: estimateMessages(payload),
      })
      if (!decision.ok) {
        // The note is for the person. Continue drops this assistant message and resumes from the tool results before it.
        const note = budgetStopMessage(decision, options.settings)
        content = content ? `${content}\n\n${note}` : note
        transcript.push({ role: 'assistant', content })
        options.onUpdate({ content, tools: tools.slice() })
        return result({ stopped: 'budget' })
      }
      let mark = performance.now()
      let streamedThisRequest = false
      const onDelta = (text: string) => {
        streamedThisRequest = true
        content = text
        const seconds = (performance.now() - mark) / 1000
        const liveRate = seconds > 0.2 ? estimateText(text) / seconds : 0
        options.onUpdate({ content, tools: tools.slice(), liveRate })
      }
      // A failed call still uses up the turn's allowance. An overflow rejection
      // shares that slot with the one tighter retry, so the count stays put
      // until the retry is sent or the token cap skips it.
      let draft: AssistantDraft
      try {
        try {
          draft = await chat(options.settings, payload, options.signal, onDelta)
        } catch (error) {
          if (streamedThisRequest || !isContextOverflowError(error)) throw error
          if (error.usage) {
            sessionTokens += error.usage.promptTokens + error.usage.completionTokens
            const seconds = Math.max((performance.now() - mark) / 1000, 0.05)
            options.onUpdate({ content, tools: tools.slice(), settled: { usage: error.usage, seconds } })
          }
          // Tighter budget, shorter tool results, earlier pictures unpinned, a
          // too-long latest user message excerpted, earlier user text excerpted
          // to a tighter cap, oversized tool-call arguments excerpted in
          // the latest group and in earlier groups, and earlier assistant
          // message content excerpted. The latest assistant message stays
          // whole. The transcript keeps the full text and the full arguments.
          const tighter = payloadFor(overflowPayloadFit(options.settings.contextWindow))
          const nextPromptTokens = estimateMessages(tighter)
          // Same request slot as the rejected send. Incrementing here would
          // make the request cap block a retry that is still allowed.
          const retryDecision = checkBudget({
            maxRequests: options.settings.maxRequests,
            maxSessionTokens: options.settings.maxSessionTokens,
            requestsSent,
            sessionTokens,
            nextPromptTokens,
          })
          if (!retryDecision.ok) {
            requestsSent += 1
            const note = overflowBudgetStopMessage(retryDecision, options.settings, sessionTokens, nextPromptTokens)
            content = content ? `${content}\n\n${note}` : note
            transcript.push({ role: 'assistant', content })
            options.onUpdate({ content, tools: tools.slice() })
            return result({ stopped: 'budget' })
          }
          mark = performance.now()
          draft = await chat(options.settings, tighter, options.signal, onDelta)
        }
      } catch (error) {
        requestsSent += 1
        // Retries inside this chat() are already summed onto the error.
        // An overflow that is about to be refit settled above and is not this error,
        // so a tighter retry is recorded on its own when it fails or returns.
        const spent = reportedSpentUsage(error)
        if (spent) {
          sessionTokens += spent.usage.promptTokens + spent.usage.completionTokens
          options.onUpdate({ content, tools: tools.slice(), settled: spent })
        }
        throw error
      }
      requestsSent += 1
      content = draft.content
      sessionTokens += draft.usage.promptTokens + draft.usage.completionTokens
      options.onUpdate({ content, tools: tools.slice(), settled: { usage: draft.usage, seconds: draft.seconds } })
      if (draft.toolCalls.length === 0) {
        transcript.push({ role: 'assistant', content })
        options.onUpdate({ content, tools: tools.slice() })
        finished = true
        break
      }
      // Providers sometimes omit or repeat call ids. Every call needs a unique one or the next request is rejected.
      const seen = new Set(tools.map((tool) => tool.id))
      const calls = draft.toolCalls.map((call, index) => {
        let id = call.id || `ax-${tools.length + index + 1}`
        while (seen.has(id)) id = `${id}-${index + 1}`
        seen.add(id)
        return { ...call, id }
      })
      transcript.push({ role: 'assistant', content: content || null, tool_calls: calls })
      for (const call of calls) {
        const view: ToolView = { id: call.id, script: scriptOf(call), output: '', status: 'running' }
        tools.push(view)
        options.onUpdate({ content, tools: tools.slice() })
        if (options.signal.aborted) {
          view.output = '! aborted'
          view.status = 'error'
        } else {
          const outcome = await runCall(call, options.io, options.signal)
          view.output = outcome.output
          view.status = outcome.ok ? 'ok' : 'error'
          if (outcome.edits.length) view.edits = outcome.edits
          edits.push(...outcome.edits)
        }
        transcript.push({ role: 'tool', tool_call_id: view.id, content: view.output || (view.status === 'ok' ? 'ok' : '! error') })
        options.onUpdate({ content, tools: tools.slice() })
      }
    }
  } catch (error) {
    if (options.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return result({ stopped: 'aborted' })
    return result({ error })
  }
  if (!finished) {
    if (options.signal.aborted) return result({ stopped: 'aborted' })
    // Out of rounds while the model still wanted tools. The note is for the person.
    // Continue drops this assistant message and resumes from the tool results before it.
    const note = ROUNDS_PAUSE_NOTE
    content = content ? `${content}\n\n${note}` : note
    transcript.push({ role: 'assistant', content })
    options.onUpdate({ content, tools: tools.slice() })
    return result({ stopped: 'rounds' })
  }
  return result()
}

async function runCall(call: OaiToolCall, io: AxIo, signal: AbortSignal): Promise<AxRun> {
  if (call.function.name !== 'ax') {
    return { ok: false, output: `! unknown tool ${call.function.name}`, cwd: '', edits: [] }
  }
  try {
    return await runAx(scriptOf(call), io, '', signal)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'error'
    return { ok: false, output: `! ${message}`, cwd: '', edits: [] }
  }
}

/** The getter wins, including a null or undefined result. Only a throw keeps the snapshot. */
function verificationForRequest(
  snapshot: VerificationState | null | undefined,
  current: (() => VerificationState | null | undefined) | undefined,
): VerificationState | null | undefined {
  if (!current) return snapshot
  try {
    return current()
  } catch {
    // A bad read must not abort the turn. The snapshot is the last evidence we still have.
    return snapshot
  }
}

/** The getter wins, including a null, undefined, or empty result. Only a throw keeps the snapshot. */
function pathsForRequest(
  snapshot: readonly string[] | null | undefined,
  current: (() => readonly string[] | null | undefined) | undefined,
): readonly string[] | null | undefined {
  if (!current) return snapshot
  try {
    return current()
  } catch {
    // A bad read must not abort the turn. The snapshot is the last dirty list we still have.
    return snapshot
  }
}

function finiteTokens(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return value
}

/**
 * Transcript to send when resuming a rounds pause or a budget stop.
 * Either note is an assistant message with no tool call, and some providers
 * reject a completion that starts from that. The tool results stay.
 */
export function transcriptBeforePause(transcript: readonly OaiMessage[]): OaiMessage[] {
  const next = transcript.slice()
  while (isPauseMessage(next.at(-1))) next.pop()
  return next
}

/** Rounds-continue name. Also drops a trailing budget-stop note. */
export function transcriptBeforeRoundsPause(transcript: readonly OaiMessage[]): OaiMessage[] {
  return transcriptBeforePause(transcript)
}

/** Drop a trailing rounds or budget pause note so a later pause does not repeat it. */
export function stripPauseNote(content: string): string {
  let current = content
  for (;;) {
    const next = stripTrailingBudgetStop(stripTrailingRoundsNote(current))
    if (next === current) return current
    current = next
  }
}

/** Rounds-continue name. Also drops a trailing budget-stop note. */
export function stripRoundsPause(content: string): string {
  return stripPauseNote(content)
}

function stripTrailingRoundsNote(content: string): string {
  const marked = `\n\n${ROUNDS_PAUSE_NOTE}`
  if (content.endsWith(marked)) return content.slice(0, -marked.length)
  if (content === ROUNDS_PAUSE_NOTE) return ''
  return content
}

function stripTrailingBudgetStop(content: string): string {
  if (!content.endsWith(BUDGET_STOP_SUFFIX)) return content
  const split = content.lastIndexOf('\n\n')
  if (split < 0) return ''
  const why = content.slice(split + 2, -BUDGET_STOP_SUFFIX.length)
  if (why.includes('\n')) return content
  return content.slice(0, split)
}

function isPauseMessage(message: OaiMessage | undefined): boolean {
  if (!message || message.role !== 'assistant' || (message.tool_calls && message.tool_calls.length > 0)) return false
  if (typeof message.content !== 'string') return false
  return message.content.includes(ROUNDS_PAUSE_NOTE) || message.content.endsWith(BUDGET_STOP_SUFFIX)
}

function scriptOf(call: OaiToolCall): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(call.function.arguments || '{}')
  } catch {
    return call.function.arguments
  }
  if (typeof parsed === 'string') return parsed
  if (parsed && typeof parsed === 'object' && 'script' in parsed) {
    const script = (parsed as { script?: unknown }).script
    if (typeof script === 'string') return script
    if (Array.isArray(script)) return script.map(String).join('\n')
  }
  return ''
}
