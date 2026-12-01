import { parseAx, tokenize, type Statement } from '../ax/parse'
import { clipFailedWithin, clipLine, splitLines } from '../ax/text'
import { isTestCommand, redactEmbeddedData, redactSecrets, type CommandEvidence, type TestEvidence, type VerificationState } from '../model/verification'
import { activeLimit, budgetNotice, BUDGET_NOTICE_PREFIX, type RequestBudget } from './budget'
import { TOOL_ROUND_NOTICE_PREFIX, toolRoundNotice, type ToolRoundBudget } from './rounds'
import { UNSAVED_NOTICE_PREFIX, UNSAVED_PATH_LIMIT, formatPathList, unsavedNotice } from './unsaved'
import { supportsVision } from './catalog'
import { userContentParts } from './images'
import type { OaiMessage } from './openai'
import { systemPrompt, wantsFrontend, type PromptMode } from './prompt'
import { estimateMessages, fitMessages, formatTokens, overflowPromptBudget, promptBudget } from './usage'

export type MentionFile = {
  path: string
  /** Null when the file could not be read. */
  content: string | null
}

export type PreviewLine = {
  role: OaiMessage['role']
  label: string
  tokens: number
}

export type RequestPreview = {
  /** Estimated tokens of the fitted payload, including the system prompt and any omission, truncation, verification, unsaved-buffer, budget, or tool-round notice. */
  estimatedTokens: number
  contextWindow: number
  /** Earlier non-system messages removed so the prompt fits the context window. */
  droppedMessages: number
  /** Dropped groups. A tool call and its results count as one turn. */
  droppedTurns: number
  /** Older tool results shortened for this request. 0 when the history already fit, or nothing was over the keep budget. */
  shortenedToolResults: number
  kept: PreviewLine[]
}

const OMISSION_PREFIX = 'Earlier conversation was omitted to fit the context window'

/**
 * Characters of one omitted user task kept in the omission digest.
 * JavaScript `string.length`, after secrets are redacted and whitespace is
 * collapsed. Longer tasks keep a head and `…`.
 */
export const OMISSION_TASK_CHARS = 80

/**
 * How many digest lines are listed in full. A longer digest keeps a short
 * head, `# +N`, and a short tail, same split as the unsaved-path notice.
 * The tail takes the extra line when the cap is odd.
 */
export const OMISSION_DIGEST_ITEMS = 12

const IMAGE_OMISSION_PREFIX = 'Earlier attached pictures were omitted to fit the context window'

const TRUNCATION_PREFIX = 'Older tool results were truncated to fit the context window'

/**
 * Same notice once the overflow fit has shortened a latest tool result.
 * It does not say only older results were cut. Ordinary fits keep
 * `TRUNCATION_PREFIX`.
 */
const TRUNCATION_WITH_LATEST_PREFIX = 'Tool results were truncated to fit the context window'
const VERIFICATION_PREFIX = 'Current verification evidence'

/**
 * Characters of an older tool result kept when the unshortened fit would
 * drop earlier turns. Split evenly into a head and a tail so a log header and
 * a trailing summary can both survive. When the omitted middle has a failure
 * line, the excerpt keeps those lines the same way `clipFailedWithin` does.
 * `# +N` is the `string.length` of one omitted span and does not count toward
 * this cap. This excerpt is rebuilt for the request only. It does not change
 * Ax command caps.
 */
export const TOOL_RESULT_KEEP_CHARS = 1_600

/**
 * Tool-result cap for the one tighter retry after a context-overflow
 * rejection. Half of `TOOL_RESULT_KEEP_CHARS`. The excerpt is still a head,
 * `# +N`, and a tail, or the existing failure clip. On this retry the same
 * cap also applies to the latest tool result. The compose preview keeps the
 * ordinary cap and still leaves that latest result whole.
 */
export const OVERFLOW_TOOL_RESULT_KEEP_CHARS = TOOL_RESULT_KEEP_CHARS / 2

/**
 * Characters of the latest user message kept on the one tighter retry after
 * a context-overflow rejection. Twice `TOOL_RESULT_KEEP_CHARS`, so it stays
 * above that ordinary tool cap (1600) and above `OVERFLOW_TOOL_RESULT_KEEP_CHARS`
 * (800). This text is the current request, so the retry keeps more of it than
 * of a tool log. The excerpt is `shrinkToolText`: a mid-log failure clip via
 * `clipFailedWithin` when that excerpt is shorter, otherwise a head, `# +N`,
 * and a tail. `# +N` is the `string.length` of the omitted span and does not
 * count toward this cap. Only the failure excerpt folds newlines. Ordinary
 * fits and the compose preview do not use this cap and leave the latest user
 * text whole. A text at or under this cap stays whole on the retry. The copy
 * is rebuilt for the request only and is not written into the transcript.
 */
export const OVERFLOW_USER_TEXT_KEEP_CHARS = TOOL_RESULT_KEEP_CHARS * 2

/**
 * Characters of each earlier user message kept on the one tighter retry after
 * a context-overflow rejection. Equal to `TOOL_RESULT_KEEP_CHARS` (1600).
 * Tighter than `OVERFLOW_USER_TEXT_KEEP_CHARS` (3200): the latest message is
 * the current request, and earlier messages are historical context, so this
 * retry keeps less of them than of the current ask. The excerpt is
 * `shrinkToolText`: a mid-log failure clip via `clipFailedWithin` when that
 * excerpt is shorter, otherwise a head, `# +N`, and a tail. `# +N` is the
 * `string.length` of the omitted span and does not count toward this cap.
 * Only the failure excerpt folds newlines. The latest user message still uses
 * `OVERFLOW_USER_TEXT_KEEP_CHARS`. Ordinary fits and the compose preview do
 * not use this cap and leave every earlier user message whole. A text at or
 * under this cap stays whole on the retry. The copy is rebuilt for the
 * request only and is not written into the transcript.
 */
export const OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS = TOOL_RESULT_KEEP_CHARS

/**
 * Characters of each tool-call `function.arguments` string kept on the one
 * tighter retry after a context-overflow rejection. Equal to
 * `TOOL_RESULT_KEEP_CHARS`, so it stays above `OVERFLOW_TOOL_RESULT_KEEP_CHARS`.
 * The excerpt is `shrinkToolText`: a mid-log failure clip via `clipFailedWithin`
 * when that excerpt is shorter, otherwise a head, `# +N`, and a tail. `# +N`
 * is the `string.length` of the omitted span and does not count toward this
 * cap. Arguments are plain text after an excerpt; they are not repaired into
 * JSON. The latest tool group and every earlier tool group use this cap.
 * Ordinary fits and the compose preview do not use this cap and leave every
 * arguments string whole. A string at or under this cap stays whole on the
 * retry. The copy is rebuilt for the request only and is not written into
 * the transcript.
 */
export const OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS = TOOL_RESULT_KEEP_CHARS

/**
 * Characters of each earlier assistant message's content kept on the one
 * tighter retry after a context-overflow rejection. Equal to
 * `TOOL_RESULT_KEEP_CHARS` (1600). That prose is historical context, not the
 * latest mid-turn reasoning, so this retry keeps less of it. The excerpt is
 * `shrinkToolText`: a mid-log failure clip via `clipFailedWithin` when that
 * excerpt is shorter, otherwise a head, `# +N`, and a tail. `# +N` is the
 * `string.length` of the omitted span and does not count toward this cap.
 * Only the failure excerpt folds newlines. The latest assistant message stays
 * whole, including long content. This slice does not rewrite `tool_calls`,
 * so already-excerpted arguments, `id`, `type`, and `function.name` stay.
 * Pictures stay. Ordinary fits and the compose preview do not use this cap
 * and leave every assistant message whole. A text at or under this cap stays
 * whole on the retry. The copy is rebuilt for the request only and is not
 * written into the transcript.
 */
export const OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS = TOOL_RESULT_KEEP_CHARS

const USER_EXCERPT_PREFIX = 'The latest user message was excerpted to fit the context window'

/**
 * Same notice when the overflow fit excerpted earlier user messages and left
 * the latest user message whole. It does not say the latest message was cut.
 */
const EARLIER_USER_EXCERPT_PREFIX = 'Earlier user messages were excerpted to fit the context window'

/**
 * Same notice once both an earlier user message and the latest user message
 * were excerpted. It does not say only the latest message, or only earlier
 * messages, were cut.
 */
const USER_EXCERPT_WITH_EARLIER_PREFIX = 'User messages were excerpted to fit the context window'

const TOOL_CALL_ARGS_EXCERPT_PREFIX = 'The latest tool-call arguments were excerpted to fit the context window'

/**
 * Same notice when the overflow fit excerpted earlier tool-call arguments and
 * left the latest group's arguments whole. It does not say the latest group
 * was cut.
 */
const EARLIER_TOOL_CALL_ARGS_EXCERPT_PREFIX = 'Earlier tool-call arguments were excerpted to fit the context window'

/**
 * Same notice once both an earlier group and the latest group were excerpted.
 * It does not say only the latest group, or only earlier groups, were cut.
 */
const TOOL_CALL_ARGS_EXCERPT_WITH_EARLIER_PREFIX = 'Tool-call arguments were excerpted to fit the context window'

/**
 * Notice when the overflow fit excerpted earlier assistant message content.
 * The latest assistant message is not named: that content stays whole.
 */
const EARLIER_ASSISTANT_EXCERPT_PREFIX = 'Earlier assistant messages were excerpted to fit the context window'

const ROLE_LABEL: Record<string, string> = {
  system: '系统',
  user: '用户',
  assistant: '助手',
  tool: '工具',
}

/** @ files at or under this many lines are inlined whole. Longer files keep a head and a tail of this many lines. */
export const MENTION_INLINE_LINES = 80

/** Same notes `send` attaches: selection or the active path, then each @ file. */
export function contextNotes(input: {
  selection: { path: string; startLine: number; endLine: number; text: string } | null
  activePath: string | null
  mentions: readonly MentionFile[]
}): string[] {
  const notes: string[] = []
  const selection = input.selection
  if (selection?.text.trim()) {
    notes.push(`sel ${selection.path}:${selection.startLine}-${selection.endLine}\n${selection.text.slice(0, 4000)}`)
  } else if (input.activePath) {
    notes.push(`file ${input.activePath}`)
  }
  for (const mention of input.mentions) {
    notes.push(mention.content == null ? `missing ${mention.path}` : mentionFileNote(mention.path, mention.content))
  }
  return notes
}

/**
 * A short file is inlined as-is, with no line numbers. A longer file is a head
 * and a tail for this request only (`file path 1:40,51:90/90`, then `12|text`).
 * The tail takes the extra line when `maxLines` is odd, same as `cat` / `clipBlock`.
 * `# +N` is the lines between the spans. This does not write the file.
 */
export function mentionFileNote(path: string, content: string, maxLines = MENTION_INLINE_LINES): string {
  const lines = splitLines(content)
  if (lines.length <= maxLines) return `file ${path}\n${content}`
  const from = 1
  const last = lines.length
  const tailCount = Math.ceil(maxLines / 2)
  const headCount = maxLines - tailCount
  const headEnd = from + headCount - 1
  const tailStart = last - tailCount + 1
  const header = `file ${path} ${from}:${headEnd},${tailStart}:${last}/${last}`
  return `${header}\n${numberedMentionLines(lines, from, headEnd)}\n# +${tailStart - headEnd - 1}\n${numberedMentionLines(lines, tailStart, last)}`
}

function numberedMentionLines(lines: string[], start: number, end: number): string {
  return lines
    .slice(start - 1, end)
    .map((line, index) => `${start + index}|${clipLine(line)}`)
    .join('\n')
}

/** Transcript plus the pending user turn, before context fitting. */
export function pendingTranscript(
  transcript: readonly OaiMessage[],
  user: string,
  images: readonly string[] | undefined,
  model: string,
): OaiMessage[] {
  const attached = supportsVision(model) ? (images ?? []) : []
  return [...transcript, { role: 'user', content: userContentParts(user, attached) }]
}

/**
 * The payload `runTurn` sends. History is fitted to `promptBudget`.
 * When that fit would drop earlier turns, older tool results are shortened
 * first (head, `# +N`, tail; a mid-log failure line stays in that excerpt)
 * so more of the conversation can stay. Shortened text is a copy for this
 * request only. The overflow retry also shortens a latest tool result that
 * is over its keep cap, with that same excerpt, and only for the request.
 * On that same retry, a latest user message whose text is over
 * `OVERFLOW_USER_TEXT_KEEP_CHARS` is shortened with that same excerpt.
 * Pictures in that message stay. Earlier user messages whose text is over
 * `OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS` are shortened with that same excerpt
 * before the fit. That cap equals `TOOL_RESULT_KEEP_CHARS` and is tighter
 * than the latest-user cap: the latest message is the current request, and
 * earlier messages are historical. Pictures in those messages stay. A text
 * at or under its cap stays whole. When user text was actually shortened and
 * that shortened message is still in the fitted payload, one system notice
 * says so. It names the latest message only when only that message was
 * excerpted, earlier messages only when only those remain, and user messages
 * when both remain. If every shortened earlier user message is then dropped,
 * the notice does not mention them. The omission notice covers those turns.
 * The notice has no image bytes and no user-message body. When nothing was
 * shortened, that notice is absent. Ordinary fits do not use these caps and
 * leave every user message whole.
 * On that same retry, a tool-call arguments string over
 * `OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS` is shortened with that same excerpt,
 * before the fit, in the latest tool group and in every earlier tool group.
 * The newest group is always kept, so that keep already sees the shorter
 * copy, and a long earlier write can still fit. That cap equals
 * `TOOL_RESULT_KEEP_CHARS`. `id`, `type`, and `function.name` stay. Pictures
 * in every tool group stay. When an
 * arguments string was actually shortened, one separate system notice says
 * so. It names the latest group only when only that group was excerpted,
 * earlier groups only when only those were excerpted, and tool-call arguments
 * when both were. The arguments are incomplete and must not be treated as the
 * full arguments. The notice has no argument text. A string at or under the
 * cap stays whole. When nothing was shortened, that notice is absent. Ordinary
 * fits do not use this cap and leave every arguments string whole.
 * On that same retry, earlier assistant message content over
 * `OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS` is shortened with that same
 * excerpt, before the fit. That cap equals `TOOL_RESULT_KEEP_CHARS`. The
 * latest assistant message stays whole, including long content. This slice
 * does not rewrite `tool_calls`, so already-excerpted arguments, `id`,
 * `type`, and `function.name` stay. Pictures on those messages stay. When an
 * earlier assistant message was actually shortened and that shortened message
 * is still in the fitted payload, one separate system notice says those
 * earlier assistant messages are incomplete and must not be treated as the
 * full text. The notice has no assistant body and no image bytes. If every
 * shortened earlier assistant message is then dropped, the notice is absent.
 * The omission notice covers those turns. Ordinary fits do not use this cap
 * and leave every assistant message whole.
 * When turns are still dropped, a system notice says how many, and names a
 * short digest of those omitted turns (clipped user tasks and workspace paths).
 * The digest is rebuilt for this request only. The overflow retry may also drop
 * pictures from before the latest user turn. When that fit actually omits one,
 * a separate system notice says those earlier pictures were left out and that
 * the model should not assume it can still see them. That notice is rebuilt
 * for the request and does not include image bytes. When a tool result was shortened,
 * a system notice says those results are incomplete. An ordinary fit only
 * shortens older results and says so. The overflow retry does not say "older"
 * once a latest result was shortened too. When this session has last-test or
 * last-command evidence, a separate system notice describes it. A fresh failed
 * test, and a finished non-test command that exited non-zero, may include a
 * short redacted output clip in that notice. A later failed non-test command,
 * or a later non-test command that timed out or did not finish, is mentioned
 * after the test notice. When editor buffers are dirty, a
 * separate system notice lists those paths. A tool-round notice always names
 * this round in the current stretch and how many tool rounds may follow.
 * When a request or token cap is active, a budget notice
 * says what remains. Notices are rebuilt for this request and are not written
 * into the session transcript. The stable system prompt stays the first message.
 * `fit` replaces that budget for one request. The context-overflow retry passes
 * `overflowPayloadFit`. The compose preview does not, so it stays the ordinary fit.
 */
export function fittedPayload(
  transcript: readonly OaiMessage[],
  mode: PromptMode,
  contextWindow?: number,
  verification?: VerificationState | null,
  budget?: RequestBudget | null,
  toolRound?: ToolRoundBudget | null,
  unsavedPaths?: readonly string[] | null,
  fit?: PayloadFit | null,
): OaiMessage[] {
  return fitForRequest(transcript, mode, contextWindow, verification, budget, toolRound, unsavedPaths, fit).messages
}

/** Token budget and tool-result cap for one fitted payload. */
export type PayloadFit = {
  /** History token budget. Omit to use `promptBudget`. */
  budget?: number
  /**
   * Tool-result keep cap, in characters. Omit to use `TOOL_RESULT_KEEP_CHARS`.
   * The excerpt stays the existing head, `# +N`, and tail, or the failure clip.
   * Ordinary fits apply it to older results. The overflow retry also applies
   * it to the latest result.
   */
  toolKeepChars?: number
  /**
   * Shorten the latest tool results with the same excerpt as older ones.
   * Set only by the context-overflow retry. Ordinary fits and the compose
   * preview leave the results a mid-turn resume just produced whole.
   */
  shrinkLatestToolResults?: boolean
  /**
   * Do not pin image groups from before the latest user turn. A tight budget
   * may drop them the same way it drops older text. The latest user turn's
   * pictures stay, and the newest group is still always kept. Set only by the
   * context-overflow retry. Ordinary fits and the compose preview leave every
   * image group pinned.
   */
  unpinHistoricalImages?: boolean
  /**
   * Shorten the latest user message text when it is over `userKeepChars`,
   * using the same excerpt as a tool result. Pictures in that message stay.
   * Earlier user messages are left for `shrinkEarlierUserText`.
   * Set only by the context-overflow retry. Ordinary fits and the compose
   * preview leave the latest user text whole.
   */
  shrinkLatestUserText?: boolean
  /**
   * Latest user-text keep cap, in characters. Used only when
   * `shrinkLatestUserText` is set. Omit to use `OVERFLOW_USER_TEXT_KEEP_CHARS`.
   * A text at or under the cap stays whole.
   */
  userKeepChars?: number
  /**
   * Shorten earlier user-message text when it is over `earlierUserKeepChars`,
   * using the same excerpt as a tool result. The latest user message is left
   * for `shrinkLatestUserText`. Pictures stay. Set only by the
   * context-overflow retry. Ordinary fits and the compose preview leave every
   * earlier user message whole.
   */
  shrinkEarlierUserText?: boolean
  /**
   * Earlier user-text keep cap, in characters. Used only when
   * `shrinkEarlierUserText` is set. Omit to use
   * `OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS`. A text at or under the cap stays
   * whole. The latest user message still uses `userKeepChars`.
   */
  earlierUserKeepChars?: number
  /**
   * Shorten tool-call `function.arguments` when a string is over
   * `toolCallArgsKeepChars`, using the same excerpt as a tool result.
   * The latest tool group and every earlier tool group are excerpted.
   * `id`, `type`, and `function.name` stay. This flag does not rewrite
   * assistant message content. Pictures in those tool groups stay. Set only
   * by the context-overflow retry. Ordinary fits and the compose preview
   * leave every arguments string whole.
   */
  shrinkLatestToolCallArgs?: boolean
  /**
   * Tool-call arguments keep cap, in characters. Used only when
   * `shrinkLatestToolCallArgs` is set, for the latest group and for earlier
   * groups. Omit to use `OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS`. A string at or
   * under the cap stays whole.
   */
  toolCallArgsKeepChars?: number
  /**
   * Shorten earlier assistant message content when it is over
   * `earlierAssistantKeepChars`, using the same excerpt as a tool result.
   * The latest assistant message stays whole. `tool_calls` stay, including
   * arguments already excerpted by `shrinkLatestToolCallArgs`. Pictures stay.
   * Set only by the context-overflow retry. Ordinary fits and the compose
   * preview leave every assistant message whole.
   */
  shrinkEarlierAssistantText?: boolean
  /**
   * Earlier assistant-text keep cap, in characters. Used only when
   * `shrinkEarlierAssistantText` is set. Omit to use
   * `OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS`. A text at or under the cap
   * stays whole. The latest assistant message is not capped here.
   */
  earlierAssistantKeepChars?: number
}

/**
 * Fit for the single retry after the model rejects a send as over its context
 * window. The reserve is about 45% of the window, and tool results use a
 * smaller keep cap. A latest tool result longer than that cap is shortened
 * with the same excerpt as an older one. Image groups from before the latest
 * user turn are not pinned, so this tighter budget can drop those pictures.
 * The latest user turn's pictures stay, and the newest group is still always
 * kept. A latest user message whose text is over `OVERFLOW_USER_TEXT_KEEP_CHARS`
 * is excerpted with the same `shrinkToolText` path before that keep. That cap
 * is only used here. Pictures in that message stay. Earlier user messages
 * whose text is over `OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS` are excerpted
 * with that same path before the keep. That cap equals `TOOL_RESULT_KEEP_CHARS`
 * and is tighter because those messages are historical, not the current
 * request. Pictures in them stay. When user text was actually shortened and
 * the shortened message remains, one user-text notice says it is incomplete.
 * The notice names the latest message only when only that message was
 * excerpted, earlier messages only when only those remain, and user messages
 * when both remain. Shortened earlier messages that the fit then drops do
 * not get that notice. It does not replace the tool-truncation notice. A tool-call arguments
 * string over `OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS` is excerpted with that same
 * path before the keep, in the latest tool group and in every earlier tool
 * group. `id`, `type`, and `function.name` stay, and pictures in every tool
 * group stay. When an arguments string was
 * actually shortened, one arguments notice says those arguments are incomplete.
 * The notice names the latest group only when only that group was excerpted,
 * earlier groups only when only those were excerpted, and tool-call arguments
 * when both were. It does not replace the tool-result, user-text, or earlier
 * picture notices. Earlier assistant message content over
 * `OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS` is excerpted with that same
 * path before the keep. That cap equals `TOOL_RESULT_KEEP_CHARS`. The latest
 * assistant message stays whole. `tool_calls` on the excerpted messages stay,
 * including arguments this fit already shortened. When an earlier assistant
 * message was actually shortened and that message remains, one assistant-text
 * notice says it is incomplete. Shortened earlier assistant messages that the
 * fit then drops do not get that notice. It does not replace the tool-result,
 * tool-call-arguments, user-text, or earlier picture notices. Notices are rebuilt for this tighter request. When a latest
 * result was shortened, the truncation notice
 * does not say that only older results were cut. When an earlier picture was
 * actually omitted, a picture notice says so and does not include the image.
 */
export function overflowPayloadFit(contextWindow?: number): PayloadFit {
  return {
    budget: overflowPromptBudget(contextWindow ?? 32_768),
    toolKeepChars: OVERFLOW_TOOL_RESULT_KEEP_CHARS,
    shrinkLatestToolResults: true,
    unpinHistoricalImages: true,
    shrinkLatestUserText: true,
    userKeepChars: OVERFLOW_USER_TEXT_KEEP_CHARS,
    shrinkEarlierUserText: true,
    earlierUserKeepChars: OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS,
    shrinkLatestToolCallArgs: true,
    toolCallArgsKeepChars: OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS,
    shrinkEarlierAssistantText: true,
    earlierAssistantKeepChars: OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS,
  }
}

function fitForRequest(
  transcript: readonly OaiMessage[],
  mode: PromptMode,
  contextWindow: number | undefined,
  verification: VerificationState | null | undefined,
  budget: RequestBudget | null | undefined,
  toolRound: ToolRoundBudget | null | undefined,
  unsavedPaths: readonly string[] | null | undefined,
  fit?: PayloadFit | null,
): { messages: OaiMessage[]; shortenedToolResults: number } {
  const windowBudget = historyBudget(contextWindow, fit)
  const keepChars = toolKeepChars(fit)
  const shrinkLatest = fit?.shrinkLatestToolResults === true
  const shrinkLatestUser = fit?.shrinkLatestUserText === true
  const userKeep = userKeepChars(fit)
  const shrinkEarlierUser = fit?.shrinkEarlierUserText === true
  const earlierKeep = earlierUserKeepChars(fit)
  const shrinkLatestArgs = fit?.shrinkLatestToolCallArgs === true
  const argsKeep = toolCallArgsKeepChars(fit)
  const shrinkEarlierAssistant = fit?.shrinkEarlierAssistantText === true
  const assistantKeep = earlierAssistantKeepChars(fit)
  const full: OaiMessage[] = [{ role: 'system', content: systemPrompt(mode) }, ...transcript]
  const evidence = verificationMessage(verification)
  const verificationCost = evidence ? estimateMessages([evidence]) : 0
  const unsaved = unsavedMessage(unsavedPaths)
  const unsavedCost = unsaved ? estimateMessages([unsaved]) : 0
  const rounds = roundNoticeMessage(toolRound)
  const roundsCost = estimateMessages([rounds])
  const limits = activeBudget(budget)
  const unpinHistoricalImages = fit?.unpinHistoricalImages === true
  const tighten = (extraReserved: number) => fitHistory(full, evidence, unsaved, rounds, windowBudget, verificationCost + unsavedCost + roundsCost + extraReserved, keepChars, shrinkLatest, unpinHistoricalImages, shrinkLatestUser, userKeep, shrinkEarlierUser, earlierKeep, shrinkLatestArgs, argsKeep, shrinkEarlierAssistant, assistantKeep)

  let fitted = tighten(0)
  if (!limits) return fitted

  // The notice names its own prompt size, so reserve that cost and correct once
  // if the first wording does not fit the same prompt budget.
  let payload = attachBudgetNotice(fitted.messages, limits)
  let reserved = estimateMessages(payload) - estimateMessages(fitted.messages)
  if (reserved > 0 && estimateMessages(payload) > windowBudget) {
    fitted = tighten(reserved)
    payload = attachBudgetNotice(fitted.messages, limits)
    const adjusted = estimateMessages(payload) - estimateMessages(fitted.messages)
    if (adjusted !== reserved && estimateMessages(payload) > windowBudget) {
      fitted = tighten(adjusted)
      payload = attachBudgetNotice(fitted.messages, limits)
    }
  }
  return { messages: payload, shortenedToolResults: fitted.shortenedToolResults }
}

function historyBudget(contextWindow: number | undefined, fit?: PayloadFit | null): number {
  const override = fit?.budget
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return override
  return promptBudget(contextWindow ?? 32_768)
}

function toolKeepChars(fit?: PayloadFit | null): number {
  const override = fit?.toolKeepChars
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return Math.floor(override)
  return TOOL_RESULT_KEEP_CHARS
}

function userKeepChars(fit?: PayloadFit | null): number {
  const override = fit?.userKeepChars
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return Math.floor(override)
  return OVERFLOW_USER_TEXT_KEEP_CHARS
}

function earlierUserKeepChars(fit?: PayloadFit | null): number {
  const override = fit?.earlierUserKeepChars
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return Math.floor(override)
  return OVERFLOW_EARLIER_USER_TEXT_KEEP_CHARS
}

function toolCallArgsKeepChars(fit?: PayloadFit | null): number {
  const override = fit?.toolCallArgsKeepChars
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return Math.floor(override)
  return OVERFLOW_TOOL_CALL_ARGS_KEEP_CHARS
}

function earlierAssistantKeepChars(fit?: PayloadFit | null): number {
  const override = fit?.earlierAssistantKeepChars
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) return Math.floor(override)
  return OVERFLOW_EARLIER_ASSISTANT_TEXT_KEEP_CHARS
}

function fitHistory(
  full: OaiMessage[],
  evidence: OaiMessage | null,
  unsaved: OaiMessage | null,
  rounds: OaiMessage,
  budget: number,
  reservedNotices: number,
  keepChars: number,
  shrinkLatest: boolean,
  unpinHistoricalImages: boolean,
  shrinkLatestUser: boolean,
  userKeep: number,
  shrinkEarlierUser: boolean,
  earlierKeep: number,
  shrinkLatestArgs: boolean,
  argsKeep: number,
  shrinkEarlierAssistant: boolean,
  assistantKeep: number,
): { messages: OaiMessage[]; shortenedToolResults: number } {
  // Excerpt before the fit so the newest group, which is always kept, is the
  // shorter copy, and earlier groups are already the shorter copy the fit can
  // still hold. Ordinary fits skip this. The transcript array is not mutated.
  const earlierShrunk = shrinkEarlierUser
    ? shrinkEarlierUserMessages(full, earlierKeep)
    : { messages: full, shortened: [] as OaiMessage[] }
  const userShrunk = shrinkLatestUser
    ? shrinkLatestUserMessage(earlierShrunk.messages, userKeep)
    : { messages: earlierShrunk.messages, shortened: false }
  const argsShrunk = shrinkLatestArgs
    ? shrinkOverflowToolCallArgs(userShrunk.messages, argsKeep)
    : { messages: userShrunk.messages, shortenedLatest: false, shortenedEarlier: false }
  // After arguments, so this copy keeps already-excerpted tool_calls and does
  // not rewrite them. The latest assistant message stays whole.
  const assistantShrunk = shrinkEarlierAssistant
    ? shrinkEarlierAssistantMessages(argsShrunk.messages, assistantKeep)
    : { messages: argsShrunk.messages, shortened: [] as OaiMessage[] }
  const source = assistantShrunk.messages
  const shortenedEarlier = earlierShrunk.shortened
  const latestShortened = userShrunk.shortened
  const shortenedAssistants = assistantShrunk.shortened
  const argsNotice = toolCallArgsNotice(argsShrunk.shortenedLatest, argsShrunk.shortenedEarlier)
  const argsNoticeCost = argsNotice ? estimateMessages([argsNotice]) : 0
  const seal = (history: OaiMessage[]) => placeAfterLeadingSystems(withUnsaved(withEvidence(history, evidence), unsaved), rounds)
  const assemble = (imageNoticeCost: number, userNoticeCost: number, assistantNoticeCost: number) => {
    const noticeReserve = reservedNotices + userNoticeCost + argsNoticeCost + assistantNoticeCost + imageNoticeCost
    const room = Math.max(1, budget - noticeReserve)
    const fitted = fitMessages(source, room, { unpinHistoricalImages })
    const dropped = droppedCounts(source, fitted)
    const dropping = dropped.messages > 0 || dropped.turns > 0
    // Ordinary fits shrink older results only after a drop. The overflow retry
    // also shrinks a latest result that is over the keep cap, even when the
    // newest group was kept whole and nothing else was dropped.
    if (!dropping && !shrinkLatest) {
      return { history: fitted, shortenedToolResults: 0 }
    }

    let scope: 'older' | 'latest' | 'all' = 'older'
    if (shrinkLatest) scope = dropping ? 'all' : 'latest'
    const shrunk = shrinkOlderToolResults(source, keepChars, scope)
    if (shrunk.shortened === 0) {
      if (!dropping) return { history: fitted, shortenedToolResults: 0 }
      const history = withOmissionNotice(source, fitted, budget, noticeReserve, unpinHistoricalImages)
      return { history, shortenedToolResults: 0 }
    }

    const truncation = truncationNotice(shrunk.shortenedLatest > 0)
    const reserved = noticeReserve + estimateMessages([truncation])
    const shrunkFitted = fitMessages(shrunk.messages, Math.max(1, budget - reserved), { unpinHistoricalImages })
    const shrunkDropped = droppedCounts(shrunk.messages, shrunkFitted)
    const history = shrunkDropped.messages <= 0 && shrunkDropped.turns <= 0
      ? shrunkFitted
      : withOmissionNotice(shrunk.messages, shrunkFitted, budget, reserved, unpinHistoricalImages)
    return {
      history: placeAfterLeadingSystems(history, truncation),
      shortenedToolResults: shrunk.shortened,
    }
  }
  const finish = (history: OaiMessage[], shortenedToolResults: number, userNotice: OaiMessage | null, assistantNotice: OaiMessage | null) => {
    let next = history
    if (userNotice) next = placeAfterLeadingSystems(next, userNotice)
    if (argsNotice) next = placeAfterLeadingSystems(next, argsNotice)
    if (assistantNotice) next = placeAfterLeadingSystems(next, assistantNotice)
    return { messages: seal(next), shortenedToolResults }
  }
  const keptIn = (history: readonly OaiMessage[], shortened: readonly OaiMessage[]) => {
    if (shortened.length === 0) return false
    const kept = new Set(history)
    return shortened.some((message) => kept.has(message))
  }
  const earlierKeptIn = (history: readonly OaiMessage[]) => keptIn(history, shortenedEarlier)
  const assistantKeptIn = (history: readonly OaiMessage[]) => keptIn(history, shortenedAssistants)
  // Reserve the assistant-text notice only while a shortened earlier assistant
  // message remains. If reserving it drops every one of those messages, fit
  // again without that notice. The omission notice covers the dropped turns.
  const fitNotingAssistants = (imageNoticeCost: number, userNoticeCost: number) => {
    if (shortenedAssistants.length === 0) {
      return { built: assemble(imageNoticeCost, userNoticeCost, 0), assistantNotice: null as OaiMessage | null }
    }
    const notice = earlierAssistantExcerptNotice()
    const cost = estimateMessages([notice])
    const keptFit = assemble(imageNoticeCost, userNoticeCost, cost)
    if (assistantKeptIn(keptFit.history)) return { built: keptFit, assistantNotice: notice }
    const droppedFit = assemble(imageNoticeCost, userNoticeCost, 0)
    if (!assistantKeptIn(droppedFit.history)) return { built: droppedFit, assistantNotice: null }
    // The excerpts fit only when the notice is not reserved. Sending them
    // would need that notice, which would drop them again. Keep the fit that
    // reserved the notice and dropped the excerpts, and omit the notice.
    return { built: keptFit, assistantNotice: null }
  }
  // Reserve the user-text notice the kept messages justify. The latest user
  // message stays in the newest group, so a latest-only notice is stable.
  // An earlier notice is reserved only while a shortened earlier user message
  // remains. If reserving it drops every one of those messages, fit again
  // without that notice. The omission notice covers the dropped turns.
  const fitNotingUsers = (imageNoticeCost: number) => {
    if (shortenedEarlier.length === 0) {
      const notice = userExcerptNotice(latestShortened, false)
      const cost = notice ? estimateMessages([notice]) : 0
      const settled = fitNotingAssistants(imageNoticeCost, cost)
      return { built: settled.built, notice, assistantNotice: settled.assistantNotice }
    }
    const keptNotice = userExcerptNotice(latestShortened, true)
    const keptCost = keptNotice ? estimateMessages([keptNotice]) : 0
    const keptSettled = fitNotingAssistants(imageNoticeCost, keptCost)
    if (earlierKeptIn(keptSettled.built.history)) {
      return { built: keptSettled.built, notice: keptNotice, assistantNotice: keptSettled.assistantNotice }
    }
    const droppedNotice = userExcerptNotice(latestShortened, false)
    const droppedCost = droppedNotice ? estimateMessages([droppedNotice]) : 0
    const droppedSettled = fitNotingAssistants(imageNoticeCost, droppedCost)
    if (!earlierKeptIn(droppedSettled.built.history)) {
      return { built: droppedSettled.built, notice: droppedNotice, assistantNotice: droppedSettled.assistantNotice }
    }
    // The excerpts fit only when the earlier notice is not reserved. Sending
    // them would need that notice, which would drop them again. Keep the fit
    // that reserved the notice and dropped the excerpts, and attach the
    // smaller notice, which fits inside that reserve.
    return { built: keptSettled.built, notice: droppedNotice, assistantNotice: keptSettled.assistantNotice }
  }
  if (!unpinHistoricalImages) {
    const settled = fitNotingUsers(0)
    return finish(settled.built.history, settled.built.shortenedToolResults, settled.notice, settled.assistantNotice)
  }

  // The picture notice is added only after a fit actually drops an earlier
  // picture. Reserve its cost and fit again so the notice stays inside the
  // same budget. A fit that drops none does not get the notice.
  let reserved = 0
  let settled = fitNotingUsers(0)
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const count = omittedPictureCount(source, settled.built.history)
    if (count <= 0) return finish(settled.built.history, settled.built.shortenedToolResults, settled.notice, settled.assistantNotice)
    const notice = imageOmissionNotice(count)
    const cost = estimateMessages([notice])
    if (cost === reserved) {
      return finish(placeAfterLeadingSystems(settled.built.history, notice), settled.built.shortenedToolResults, settled.notice, settled.assistantNotice)
    }
    reserved = cost
    settled = fitNotingUsers(reserved)
  }
  const count = omittedPictureCount(source, settled.built.history)
  if (count <= 0) return finish(settled.built.history, settled.built.shortenedToolResults, settled.notice, settled.assistantNotice)
  return finish(placeAfterLeadingSystems(settled.built.history, imageOmissionNotice(count)), settled.built.shortenedToolResults, settled.notice, settled.assistantNotice)
}

export function roleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role
}

export function messageLabel(message: OaiMessage): string {
  if (message.role === 'system') {
    const text = textOf(message.content)
    if (text.startsWith(OMISSION_PREFIX)) return '上下文说明'
    if (text.startsWith(IMAGE_OMISSION_PREFIX)) return '图片说明'
    if (text.startsWith(TRUNCATION_PREFIX) || text.startsWith(TRUNCATION_WITH_LATEST_PREFIX)) return '工具节选'
    if (
      text.startsWith(USER_EXCERPT_PREFIX)
      || text.startsWith(EARLIER_USER_EXCERPT_PREFIX)
      || text.startsWith(USER_EXCERPT_WITH_EARLIER_PREFIX)
    ) return '用户节选'
    if (
      text.startsWith(TOOL_CALL_ARGS_EXCERPT_PREFIX)
      || text.startsWith(EARLIER_TOOL_CALL_ARGS_EXCERPT_PREFIX)
      || text.startsWith(TOOL_CALL_ARGS_EXCERPT_WITH_EARLIER_PREFIX)
    ) return '参数节选'
    if (text.startsWith(EARLIER_ASSISTANT_EXCERPT_PREFIX)) return '助手节选'
    if (text.startsWith(VERIFICATION_PREFIX)) return '验证证据'
    if (text.startsWith(UNSAVED_NOTICE_PREFIX)) return '未保存'
    if (text.startsWith(TOOL_ROUND_NOTICE_PREFIX)) return '轮次'
    if (text.startsWith(BUDGET_NOTICE_PREFIX)) return '预算'
    return '系统提示'
  }
  const images = imageCount(message.content)
  if (message.role === 'tool') return clip(textOf(message.content)) || '工具结果'
  if (message.tool_calls?.length) {
    const name = message.tool_calls[0]?.function.name || '工具'
    const extra = message.tool_calls.length > 1 ? ` +${message.tool_calls.length - 1}` : ''
    return `${name}${extra}`
  }
  const raw = textOf(message.content)
  const text = clip(message.role === 'user' ? askText(raw) : raw)
  if (images > 0) return text ? `${text} · 图片 ${images}` : `图片 ${images}`
  return text || roleLabel(message.role)
}

export function buildRequestPreview(input: {
  transcript: readonly OaiMessage[]
  user: string
  images?: readonly string[]
  model: string
  contextWindow?: number
  mode?: PromptMode
  /** In-memory status-bar evidence. Omitted when there is nothing to report. */
  verification?: VerificationState | null
  /** Same caps and counters the send will use. No notice when both caps are inactive. */
  maxRequests?: number
  maxSessionTokens?: number
  /** Completions already sent in this user turn. The compose box passes 0. */
  requestsSent?: number
  /** Prompt + completion tokens already counted for the session. */
  sessionTokens?: number
  /**
   * 0-based tool round in this stretch. Omit to preview round 1 of `MAX_ROUNDS`,
   * which is the first request of a new send and of a fresh 继续 stretch.
   * A mid-stretch resume passes that stretch's current round.
   */
  toolRound?: number
  /** Stretch length. Omit to use `MAX_ROUNDS`. */
  maxToolRounds?: number
  /**
   * Workspace-relative paths whose editor text is not the saved copy.
   * Omit, or pass none, when every open buffer is clean.
   */
  unsavedPaths?: readonly string[] | null
}): RequestPreview {
  const mode = input.mode ?? (wantsFrontend(input.user) ? 'frontend' : 'default')
  const contextWindow = positive(input.contextWindow) ?? 32_768
  const pending = pendingTranscript(input.transcript, input.user, input.images, input.model)
  const fitted = fitForRequest(pending, mode, contextWindow, input.verification, {
    maxRequests: input.maxRequests,
    maxSessionTokens: input.maxSessionTokens,
    requestsSent: input.requestsSent,
    sessionTokens: input.sessionTokens,
  }, {
    round: input.toolRound,
    maxRounds: input.maxToolRounds,
  }, input.unsavedPaths)
  const payload = fitted.messages
  const before = pending.filter((message) => message.role !== 'system')
  const after = payload.filter((message) => message.role !== 'system')
  return {
    estimatedTokens: estimateMessages(payload),
    contextWindow,
    droppedMessages: before.length - after.length,
    droppedTurns: countTurns(before) - countTurns(after),
    shortenedToolResults: fitted.shortenedToolResults,
    kept: payload.map((message) => ({
      role: message.role,
      label: messageLabel(message),
      tokens: estimateMessages([message]),
    })),
  }
}

export function previewSummary(preview: RequestPreview): string {
  const dropped = preview.droppedMessages <= 0
    ? '没有略过更早的消息'
    : preview.droppedTurns === preview.droppedMessages
      ? `略过 ${preview.droppedMessages} 条更早的消息`
      : `略过 ${preview.droppedTurns} 轮、${preview.droppedMessages} 条更早的消息`
  const shortened = preview.shortenedToolResults > 0
    ? ` · 缩短了 ${preview.shortenedToolResults} 条更早的工具结果`
    : ''
  return `估计 ${formatTokens(preview.estimatedTokens)} / 上下文 ${formatTokens(preview.contextWindow)} · ${dropped}${shortened}`
}

/**
 * The omission notice has to fit in the same prompt budget. `reserved` is the
 * token cost of notices already set aside (verification, the unsaved-buffer notice,
 * the tool-round notice, truncation when tool results were shortened, the
 * user-text excerpt notice when latest, earlier, or both user texts were
 * shortened and that notice will be attached, the tool-call
 * arguments notice when latest, earlier, or both groups' arguments were shortened,
 * and the earlier-assistant excerpt notice when a shortened earlier assistant
 * message will still be attached).
 * The digest is part of that notice, so its cost is reserved the same way.
 * If the first fit left too little slack, fit again with that cost reserved.
 * A longer digest can name more dropped turns, so the notice is rebuilt from
 * the fit that is about to be sent. The newest turn stays. Ordinary fits keep
 * image groups too. The overflow fit can drop earlier image groups when
 * `unpinHistoricalImages` is set; the latest user turn's pictures stay.
 * Counts are taken from the fit that is actually sent, so a later pass can
 * name a few more dropped turns.
 */
function withOmissionNotice(
  full: OaiMessage[],
  first: OaiMessage[],
  budget: number,
  reserved = 0,
  unpinHistoricalImages = false,
): OaiMessage[] {
  let fitted = first
  let room = Math.max(1, budget - reserved)
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const dropped = droppedCounts(full, fitted)
    if (dropped.messages <= 0 && dropped.turns <= 0) return fitted
    const notice = omissionNotice(dropped, omittedMessages(full, fitted))
    const cost = estimateMessages([notice]) + reserved
    if (estimateMessages(fitted) + cost <= budget) return placeNotice(fitted, notice)
    const next = Math.max(1, budget - cost)
    if (next >= room) return placeNotice(fitted, notice)
    room = next
    fitted = fitMessages(full, next, { unpinHistoricalImages })
  }
  const dropped = droppedCounts(full, fitted)
  if (dropped.messages <= 0 && dropped.turns <= 0) return fitted
  return placeNotice(fitted, omissionNotice(dropped, omittedMessages(full, fitted)))
}

function omissionNotice(dropped: { messages: number; turns: number }, omitted: readonly OaiMessage[]): OaiMessage {
  const counts = [
    dropped.turns > 0 ? counted(dropped.turns, 'turn') : '',
    dropped.messages > 0 ? counted(dropped.messages, 'message') : '',
  ].filter(Boolean).join(', ')
  return {
    role: 'system',
    content: `${OMISSION_PREFIX}: ${counts}. You do not have that earlier history. Do not assume what you said or did. Re-read files or ask if you need it. The latest user message and the messages that remain are what you have.\n${omissionDigest(omitted)}`,
  }
}

const DIGEST_INTRO = 'Omitted prefix, rebuilt for this request only. Lines are clipped user tasks and workspace paths. They are not the omitted messages, file contents, or tool output.'
const DIGEST_EMPTY = 'Omitted prefix, rebuilt for this request only. No user task or workspace path was left to name.'
const DIGEST_MORE = 'Some omitted items were left out of this digest.'

/**
 * Deterministic digest of the messages that did not survive the fit.
 * Rebuilt for this request. It is not written into the transcript.
 */
function omissionDigest(omitted: readonly OaiMessage[]): string {
  const lines = digestLines(omitted)
  if (lines.length === 0) return DIGEST_EMPTY
  const more = lines.length > OMISSION_DIGEST_ITEMS ? `\n${DIGEST_MORE}` : ''
  return `${DIGEST_INTRO}\n${clipDigest(lines)}${more}`
}

function clipDigest(lines: readonly string[]): string {
  if (lines.length <= OMISSION_DIGEST_ITEMS) return lines.join('\n')
  const tail = Math.ceil(OMISSION_DIGEST_ITEMS / 2)
  const head = OMISSION_DIGEST_ITEMS - tail
  const hidden = lines.length - OMISSION_DIGEST_ITEMS
  return [...lines.slice(0, head), `# +${hidden}`, ...lines.slice(lines.length - tail)].join('\n')
}

function digestLines(omitted: readonly OaiMessage[]): string[] {
  const seen = new Set<string>()
  const lines: string[] = []
  const addPath = (raw: string) => {
    const path = cleanDigestPath(raw)
    if (!path || seen.has(path)) return
    seen.add(path)
    lines.push(path)
  }
  for (const message of omitted) {
    if (message.role === 'user') {
      const parsed = userDigest(textOf(message.content))
      if (parsed.task) lines.push(`user: ${parsed.task}`)
      for (const path of parsed.paths) addPath(path)
      continue
    }
    if (message.role === 'assistant') {
      for (const path of assistantPaths(message)) addPath(path)
      continue
    }
    if (message.role === 'tool') {
      for (const path of headerPaths(textOf(message.content))) addPath(path)
    }
  }
  return lines
}

function omittedMessages(before: readonly OaiMessage[], after: readonly OaiMessage[]): OaiMessage[] {
  const kept = new Set<OaiMessage>(after)
  return before.filter((message) => message.role !== 'system' && !kept.has(message))
}

function userDigest(text: string): { task: string; paths: string[] } {
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  const taskSource = userTaskSource(normalized)
  const paths: string[] = []
  for (const line of normalized.split('\n')) {
    const path = noteHeaderPath(line)
    if (path) paths.push(path)
  }
  paths.push(...mentionPaths(taskSource), ...prosePaths(taskSource))
  return { task: clipTask(taskSource), paths }
}

/**
 * A message that starts with file / sel / missing notes keeps the ask, not the
 * attached file or selection. Path-only and numbered notes have no raw blank
 * line, so the text after the first blank line is the ask. A raw file or
 * selection can contain a blank line, so only the last paragraph is the ask:
 * `userContent` appends that ask at the end.
 */
function userTaskSource(text: string): string {
  if (!/^(?:file |missing |sel )/.test(text)) return text
  if (notesHaveRawBody(text)) {
    const parts = text.split(/\n\n/)
    return parts.length < 2 ? '' : (parts[parts.length - 1] ?? '')
  }
  const parts = text.split(/\n\n/)
  return parts.slice(1).join('\n\n')
}

function notesHaveRawBody(text: string): boolean {
  const lines = text.split('\n')
  let raw = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line === '') break
    const kind = noteKind(line)
    if (!kind) break
    if (kind === 'numbered') {
      while (isExcerptLine(lines[index + 1] ?? '')) index += 1
      continue
    }
    if (kind === 'plain') continue
    const next = lines[index + 1]
    if (next == null || next === '' || noteKind(next)) continue
    raw = true
    while (lines[index + 1] != null && lines[index + 1] !== '' && !noteKind(lines[index + 1] ?? '')) index += 1
  }
  return raw
}

function noteKind(line: string): 'plain' | 'numbered' | 'sel' | 'file' | null {
  if (/^sel \S+:\d+-\d+$/.test(line)) return 'sel'
  if (/^file \S+ \d+:\d+/.test(line)) return 'numbered'
  if (/^missing \S+$/.test(line)) return 'plain'
  if (/^file \S+$/.test(line)) return 'file'
  return null
}

function noteHeaderPath(line: string): string | null {
  const sel = /^sel (\S+):\d+-\d+$/.exec(line)
  if (sel?.[1]) return sel[1]
  const numbered = /^file (\S+) \d+:\d+/.exec(line)
  if (numbered?.[1]) return numbered[1]
  const plain = /^(?:file|missing) (\S+)$/.exec(line)
  if (plain?.[1]) return plain[1]
  return null
}

function isExcerptLine(line: string): boolean {
  return /^\d+\|/.test(line) || /^# \+\d+$/.test(line)
}

function clipTask(text: string): string {
  const flat = redactSecrets(text).replace(/\s+/g, ' ').trim()
  if (!flat || flat === '[data]' || flat === '[secret]') return ''
  if (flat.length <= OMISSION_TASK_CHARS) return flat
  return `${flat.slice(0, OMISSION_TASK_CHARS)}…`
}

function mentionPaths(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(/(^|\s)@([^\s@]+)/g)) {
    if (match[2]) found.push(match[2])
  }
  return found
}

function prosePaths(text: string): string[] {
  const found: string[] = []
  for (const token of text.split(/[\s`'"]+/)) {
    if (!token.includes('/') && !token.includes('\\')) continue
    if (/^[a-z][a-z0-9+.-]*:/i.test(token)) continue
    found.push(token)
  }
  return found
}

function headerPaths(text: string): string[] {
  const found: string[] = []
  for (const line of text.split('\n')) {
    const match = /^@\s+(\S+)/.exec(line.trim())
    if (match?.[1]) found.push(match[1])
  }
  return found
}

function assistantPaths(message: OaiMessage): string[] {
  const text = textOf(message.content)
  const visible = text.split('\n').filter((line) => !/^\d+\|/.test(line)).join('\n')
  return [...headerPaths(text), ...mentionPaths(visible), ...prosePaths(visible), ...axPathsFromCalls(message)]
}

function axPathsFromCalls(message: OaiMessage): string[] {
  const found: string[] = []
  for (const call of message.tool_calls ?? []) {
    if (call.function.name !== 'ax') continue
    found.push(...axScriptPaths(call.function.arguments))
  }
  return found
}

function axScriptPaths(raw: string): string[] {
  let script = ''
  try {
    const parsed = JSON.parse(raw) as { script?: unknown }
    if (typeof parsed.script !== 'string') return []
    script = parsed.script
  } catch {
    return []
  }
  try {
    return statementPaths(parseAx(script))
  } catch {
    return looseAxPaths(script)
  }
}

function statementPaths(statements: readonly Statement[]): string[] {
  const paths: string[] = []
  for (const statement of statements) {
    switch (statement.op) {
      case 'ls':
      case 'tree':
      case 'rg':
        if (statement.path) paths.push(statement.path)
        break
      case 'cat':
      case 'stat':
      case 'cd':
      case 'mkdir':
      case 'rm':
      case 'write':
      case 'rp':
        paths.push(statement.path)
        break
      case 'mv':
      case 'cp':
        paths.push(statement.from, statement.to)
        break
      default:
        break
    }
  }
  return paths
}

/** Command paths only. write / rp bodies and ps commands stay out. */
function looseAxPaths(script: string): string[] {
  const paths: string[] = []
  const lines = script.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n')
  let inBody = false
  for (const raw of lines) {
    if (inBody) {
      if (raw === '.') inBody = false
      continue
    }
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!') || trimmed === 'ps' || trimmed.startsWith('ps ')) continue
    let tokens: string[]
    try {
      tokens = tokenize(trimmed)
    } catch {
      continue
    }
    const op = tokens[0]
    if (!op) continue
    if (op === 'write' || op === 'rp') {
      if (tokens[1]) paths.push(tokens[1])
      inBody = true
      continue
    }
    if (op === 'mv' || op === 'cp') {
      if (tokens[1]) paths.push(tokens[1])
      if (tokens[2]) paths.push(tokens[2])
      continue
    }
    if (op === 'rg') {
      if (tokens[2]) paths.push(tokens[2])
      continue
    }
    if (op === 'cat' || op === 'stat' || op === 'cd' || op === 'mkdir' || op === 'rm' || op === 'ls' || op === 'tree') {
      const path = tokens[1]
      if (path && !/^\d+$/.test(path)) paths.push(path)
    }
  }
  return paths
}

function cleanDigestPath(raw: string): string | null {
  let path = raw.trim().replaceAll('\\', '/')
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return null
  if (path.startsWith('./')) path = path.slice(2)
  if (path.startsWith('/')) path = path.slice(1)
  path = path.replace(/:\d+(?:-\d+)?$/, '')
  path = path.replace(/[),.;:]+$/g, '')
  if (!path || path.length > 180) return null
  if (!/^[A-Za-z0-9_.\-/]+$/.test(path)) return null
  const segments = path.split('/')
  if (segments.some((part) => !part || part === '.' || part === '..')) return null
  if (!/[A-Za-z]/.test(path)) return null
  const first = segments[0] ?? ''
  if (segments.length > 1 && /^[A-Za-z0-9-]+\.[A-Za-z]{2,}$/.test(first)) return null
  if (isSecretToken(path)) return null
  return path
}

function isSecretToken(text: string): boolean {
  return /(?:^|\/)(?:sk-[A-Za-z0-9_-]{8,}|sk_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{16})(?:\/|$)/.test(text)
}

function counted(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

function droppedCounts(before: readonly OaiMessage[], after: readonly OaiMessage[]): { messages: number; turns: number } {
  const earlier = before.filter((message) => message.role !== 'system')
  const kept = after.filter((message) => message.role !== 'system')
  return {
    messages: earlier.length - kept.length,
    turns: countTurns(earlier) - countTurns(kept),
  }
}

function withEvidence(history: OaiMessage[], evidence: OaiMessage | null): OaiMessage[] {
  return evidence ? placeAfterLeadingSystems(history, evidence) : history
}

function withUnsaved(history: OaiMessage[], notice: OaiMessage | null): OaiMessage[] {
  return notice ? placeAfterLeadingSystems(history, notice) : history
}

function unsavedMessage(paths: readonly string[] | null | undefined): OaiMessage | null {
  const content = unsavedNotice(paths)
  if (!content) return null
  return { role: 'system', content }
}

function roundNoticeMessage(position: ToolRoundBudget | null | undefined): OaiMessage {
  return { role: 'system', content: toolRoundNotice(position) }
}

function activeBudget(budget: RequestBudget | null | undefined): RequestBudget | null {
  if (!budget) return null
  if (activeLimit(budget.maxRequests) == null && activeLimit(budget.maxSessionTokens) == null) return null
  return budget
}

/**
 * Attach the budget notice after the other leading system notices.
 * The remaining-token figure includes this notice: write it, measure the
 * payload, and rewrite once if that cost changes the figure.
 */
function attachBudgetNotice(messages: OaiMessage[], budget: RequestBudget): OaiMessage[] {
  let promptTokens = estimateMessages(messages)
  let payload = messages
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const text = budgetNotice({ ...budget, promptTokens })
    if (!text) return messages
    payload = placeAfterLeadingSystems(messages, { role: 'system', content: text })
    const actual = estimateMessages(payload)
    if (actual === promptTokens) return payload
    promptTokens = actual
  }
  const text = budgetNotice({ ...budget, promptTokens })
  return text ? placeAfterLeadingSystems(messages, { role: 'system', content: text }) : payload
}

/**
 * Copies every user message except the latest one when `shrinkToolText`
 * returns a shorter string. String content and each text part use that path.
 * Image parts stay on the copy. A message at or under the cap stays the same
 * object. The latest user message is the last `role === 'user'` message, same
 * as `shrinkLatestUserMessage`, and is left for that function. `shortened`
 * is the copied messages, so a later fit can tell whether an excerpt remains.
 * The input array is not mutated.
 */
/**
 * Copies every assistant message except the latest one when `shrinkToolText`
 * returns a shorter string. String content and each text part use that path.
 * Image parts stay on the copy. `tool_calls` stay, including arguments this
 * fit already excerpted; this slice does not rewrite them. A message at or
 * under the cap stays the same object. The latest assistant message is the
 * last `role === 'assistant'` message and stays whole, including long content.
 * `shortened` is the copied messages, so a later fit can tell whether an
 * excerpt remains. The input array is not mutated.
 */
function shrinkEarlierAssistantMessages(
  messages: readonly OaiMessage[],
  keepChars: number,
): { messages: OaiMessage[]; shortened: OaiMessage[] } {
  let latest = -1
  for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
    if (messages[cursor]?.role === 'assistant') {
      latest = cursor
      break
    }
  }
  const shortened: OaiMessage[] = []
  let changed = false
  const next = messages.map((message, index) => {
    if (message.role !== 'assistant' || index === latest) return message
    const shrunk = shrinkToolMessage(message, keepChars)
    if (shrunk === message) return message
    changed = true
    shortened.push(shrunk)
    return shrunk
  })
  if (!changed) return { messages: messages as OaiMessage[], shortened }
  return { messages: next, shortened }
}

function shrinkEarlierUserMessages(
  messages: readonly OaiMessage[],
  keepChars: number,
): { messages: OaiMessage[]; shortened: OaiMessage[] } {
  let latest = -1
  for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
    if (messages[cursor]?.role === 'user') {
      latest = cursor
      break
    }
  }
  const shortened: OaiMessage[] = []
  let changed = false
  const next = messages.map((message, index) => {
    if (message.role !== 'user' || index === latest) return message
    const shrunk = shrinkToolMessage(message, keepChars)
    if (shrunk === message) return message
    changed = true
    shortened.push(shrunk)
    return shrunk
  })
  if (!changed) return { messages: messages as OaiMessage[], shortened }
  return { messages: next, shortened }
}

/**
 * Copies the latest user message only when `shrinkToolText` returns a shorter
 * excerpt. String content and each text part use that same path. Image parts
 * stay on the copy. Earlier user messages are left for
 * `shrinkEarlierUserMessages`. The input array is not mutated.
 */
function shrinkLatestUserMessage(
  messages: readonly OaiMessage[],
  keepChars: number,
): { messages: OaiMessage[]; shortened: boolean } {
  let index = -1
  for (let cursor = messages.length - 1; cursor >= 0; cursor -= 1) {
    if (messages[cursor]?.role === 'user') {
      index = cursor
      break
    }
  }
  if (index < 0) return { messages: messages as OaiMessage[], shortened: false }
  const message = messages[index]
  if (!message) return { messages: messages as OaiMessage[], shortened: false }
  const shrunk = shrinkToolMessage(message, keepChars)
  if (shrunk === message) return { messages: messages as OaiMessage[], shortened: false }
  const next = messages.slice()
  next[index] = shrunk
  return { messages: next, shortened: true }
}

/**
 * Copies a tool result only when `shrinkToolText` returns a shorter excerpt.
 * `older` leaves the latest tool group whole, including a mid-turn resume.
 * `latest` shortens only that group. `all` shortens both. Ordinary fits pass
 * `older`. The overflow retry passes `latest` when nothing else would be
 * dropped, and `all` when earlier turns would be dropped.
 * `shortened` counts every shortened tool result. `shortenedLatest` counts
 * only those in the latest tool group, so the notice can stay accurate.
 */
function shrinkOlderToolResults(
  messages: readonly OaiMessage[],
  keepChars: number,
  scope: 'older' | 'latest' | 'all',
): { messages: OaiMessage[]; shortened: number; shortenedLatest: number } {
  const latest = latestToolResults(messages)
  let shortened = 0
  let shortenedLatest = 0
  const next = messages.map((message) => {
    if (message.role !== 'tool') return message
    const isLatest = latest.has(message)
    if (scope === 'older' && isLatest) return message
    if (scope === 'latest' && !isLatest) return message
    const shrunk = shrinkToolMessage(message, keepChars)
    if (shrunk === message) return message
    shortened += 1
    if (isLatest) shortenedLatest += 1
    return shrunk
  })
  if (shortened === 0) return { messages: messages as OaiMessage[], shortened: 0, shortenedLatest: 0 }
  return { messages: next, shortened, shortenedLatest }
}

/**
 * Each assistant `tool_calls` message that has at least one following tool
 * result, plus those results. A lone tool message with no assistant call is
 * its own group. System notices are not part of a group. The last group is
 * the latest one.
 */
function toolGroups(messages: readonly OaiMessage[]): OaiMessage[][] {
  const nonSystem = messages.filter((message) => message.role !== 'system')
  const groups: OaiMessage[][] = []
  for (let index = 0; index < nonSystem.length; index += 1) {
    const message = nonSystem[index]
    if (!message) continue
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const group = [message]
      while (nonSystem[index + 1]?.role === 'tool') {
        index += 1
        const tool = nonSystem[index]
        if (tool) group.push(tool)
      }
      if (group.some((item) => item.role === 'tool')) groups.push(group)
      continue
    }
    if (message.role === 'tool') groups.push([message])
  }
  return groups
}

/**
 * The latest assistant message that has `tool_calls`, plus the tool results
 * that follow it. A lone tool message with no assistant call is just that
 * message. System notices are not part of the group.
 */
function latestToolGroup(messages: readonly OaiMessage[]): readonly OaiMessage[] | null {
  const groups = toolGroups(messages)
  return groups[groups.length - 1] ?? null
}

function latestToolResults(messages: readonly OaiMessage[]): Set<OaiMessage> {
  const kept = new Set<OaiMessage>()
  for (const message of latestToolGroup(messages) ?? []) {
    if (message.role === 'tool') kept.add(message)
  }
  return kept
}

/**
 * Copies tool-call arguments on the overflow retry. The latest group and every
 * earlier group use `shrinkToolText`. `id`, `type`, `function.name`, and the
 * assistant message content stay. A call whose arguments are not shortened
 * stays the same object. The input array is not mutated.
 */
function shrinkOverflowToolCallArgs(
  messages: readonly OaiMessage[],
  keepChars: number,
): { messages: OaiMessage[]; shortenedLatest: boolean; shortenedEarlier: boolean } {
  const earlier = shrinkEarlierToolCallArgs(messages, keepChars)
  const latest = shrinkLatestToolCallArgs(earlier.messages, keepChars)
  return {
    messages: latest.messages,
    shortenedLatest: latest.shortened,
    shortenedEarlier: earlier.shortened,
  }
}

/**
 * Copies each earlier tool group's assistant message only when `shrinkToolText`
 * returns a shorter arguments string. The latest group is left for
 * `shrinkLatestToolCallArgs`. The input array is not mutated.
 */
function shrinkEarlierToolCallArgs(
  messages: readonly OaiMessage[],
  keepChars: number,
): { messages: OaiMessage[]; shortened: boolean } {
  const groups = toolGroups(messages)
  if (groups.length <= 1) return { messages: messages as OaiMessage[], shortened: false }
  const replacements = new Map<OaiMessage, OaiMessage>()
  let shortened = false
  for (const group of groups.slice(0, -1)) {
    const assistant = group.find((message) => message.role === 'assistant' && message.tool_calls?.length)
    if (!assistant) continue
    const shrunk = shrinkAssistantToolCallArgs(assistant, keepChars)
    if (!shrunk.shortened) continue
    shortened = true
    replacements.set(assistant, shrunk.message)
  }
  if (!shortened) return { messages: messages as OaiMessage[], shortened: false }
  return {
    messages: messages.map((message) => replacements.get(message) ?? message),
    shortened: true,
  }
}

/**
 * Copies the latest tool group's assistant message only when `shrinkToolText`
 * returns a shorter arguments string. `id`, `type`, `function.name`, and the
 * message content stay. Other calls on that message stay the same object when
 * their arguments are not shortened. Earlier groups are not rewritten. The
 * input array is not mutated.
 */
function shrinkLatestToolCallArgs(
  messages: readonly OaiMessage[],
  keepChars: number,
): { messages: OaiMessage[]; shortened: boolean } {
  const assistant = latestToolGroup(messages)?.find((message) => message.role === 'assistant' && message.tool_calls?.length)
  if (!assistant) return { messages: messages as OaiMessage[], shortened: false }
  const shrunk = shrinkAssistantToolCallArgs(assistant, keepChars)
  if (!shrunk.shortened) return { messages: messages as OaiMessage[], shortened: false }
  const index = messages.indexOf(assistant)
  if (index < 0) return { messages: messages as OaiMessage[], shortened: false }
  const next = messages.slice()
  next[index] = shrunk.message
  return { messages: next, shortened: true }
}

/**
 * One assistant message. A call stays the same object when `shrinkToolText`
 * does not return a shorter arguments string. Content, `id`, `type`, and
 * `function.name` stay.
 */
function shrinkAssistantToolCallArgs(
  assistant: OaiMessage,
  keepChars: number,
): { message: OaiMessage; shortened: boolean } {
  const calls = assistant.tool_calls
  if (!calls?.length) return { message: assistant, shortened: false }
  let shortened = false
  const nextCalls = calls.map((call) => {
    const next = shrinkToolText(call.function.arguments, keepChars)
    if (next === call.function.arguments) return call
    shortened = true
    return { ...call, function: { ...call.function, arguments: next } }
  })
  if (!shortened) return { message: assistant, shortened: false }
  return { message: { ...assistant, tool_calls: nextCalls }, shortened: true }
}

function shrinkToolMessage(message: OaiMessage, keepChars: number): OaiMessage {
  const content = message.content
  if (typeof content === 'string') {
    const next = shrinkToolText(content, keepChars)
    if (next === content) return message
    return { ...message, content: next }
  }
  if (!Array.isArray(content)) return message
  let changed = false
  const parts = content.map((part) => {
    if (part.type !== 'text') return part
    const next = shrinkToolText(part.text, keepChars)
    if (next === part.text) return part
    changed = true
    return { ...part, text: next }
  })
  if (!changed) return message
  return { ...message, content: parts }
}

/**
 * Over the keep cap, keep a mid-log failure line when `clipFailedWithin`
 * finds one and that excerpt is shorter. A failure excerpt that is not
 * shorter leaves the log whole, so the failure is not dropped. With no
 * failure line in the omitted middle, the head, `# +N`, and tail stay on
 * the current character split. Only the failure excerpt folds newlines.
 */
function shrinkToolText(text: string, keepChars: number): string {
  const keep = Math.max(1, Math.floor(keepChars))
  if (text.length <= keep) return text
  const failed = clipFailedWithin(text, keep)
  if (failed !== null) {
    if (failed.length < text.length) return failed
    return text
  }
  const omitted = text.length - keep
  const marker = `\n# +${omitted}\n`
  if (keep + marker.length >= text.length) return text
  const headChars = Math.ceil(keep / 2)
  const tailChars = keep - headChars
  return `${text.slice(0, headChars)}${marker}${text.slice(text.length - tailChars)}`
}

function imageOmissionNotice(count: number): OaiMessage {
  return {
    role: 'system',
    content: `${IMAGE_OMISSION_PREFIX}: ${counted(count, 'picture')}. You do not have those pictures. Do not assume you can still see them.`,
  }
}

function omittedPictureCount(before: readonly OaiMessage[], after: readonly OaiMessage[]): number {
  return Math.max(0, pictureCount(before) - pictureCount(after))
}

function pictureCount(messages: readonly OaiMessage[]): number {
  let count = 0
  for (const message of messages) count += imageCount(message.content)
  return count
}

function earlierAssistantExcerptNotice(): OaiMessage {
  return {
    role: 'system',
    content: `${EARLIER_ASSISTANT_EXCERPT_PREFIX}. They are incomplete. Do not treat them as the full text.`,
  }
}

function userExcerptNotice(latest: boolean, earlier: boolean): OaiMessage | null {
  if (!latest && !earlier) return null
  if (latest && earlier) {
    return {
      role: 'system',
      content: `${USER_EXCERPT_WITH_EARLIER_PREFIX}. They are incomplete. Do not treat them as the full text.`,
    }
  }
  if (latest) {
    return {
      role: 'system',
      content: `${USER_EXCERPT_PREFIX}. It is incomplete. Do not treat it as the full text.`,
    }
  }
  return {
    role: 'system',
    content: `${EARLIER_USER_EXCERPT_PREFIX}. They are incomplete. Do not treat them as the full text.`,
  }
}

function toolCallArgsNotice(latest: boolean, earlier: boolean): OaiMessage | null {
  if (!latest && !earlier) return null
  const prefix = latest && earlier
    ? TOOL_CALL_ARGS_EXCERPT_WITH_EARLIER_PREFIX
    : latest
      ? TOOL_CALL_ARGS_EXCERPT_PREFIX
      : EARLIER_TOOL_CALL_ARGS_EXCERPT_PREFIX
  return {
    role: 'system',
    content: `${prefix}. They are incomplete. Do not treat them as the full arguments. Re-read the file or re-run the tool if you need the missing part.`,
  }
}

function truncationNotice(includeLatest: boolean): OaiMessage {
  const prefix = includeLatest ? TRUNCATION_WITH_LATEST_PREFIX : TRUNCATION_PREFIX
  return {
    role: 'system',
    content: `${prefix}. They are incomplete. Do not treat them as the full output. Re-run the tool if you need the missing part.`,
  }
}

function placeNotice(fitted: readonly OaiMessage[], notice: OaiMessage): OaiMessage[] {
  const prompt = fitted[0]
  if (!prompt || prompt.role !== 'system') return [notice, ...fitted]
  return [prompt, notice, ...fitted.slice(1)]
}

/** After the stable prompt and an omission notice, when that notice is present. */
function placeAfterLeadingSystems(fitted: readonly OaiMessage[], notice: OaiMessage): OaiMessage[] {
  let index = 0
  while (fitted[index]?.role === 'system') index += 1
  if (index === 0) return [notice, ...fitted]
  return [...fitted.slice(0, index), notice, ...fitted.slice(index)]
}

/**
 * The last real test run, when there is one, otherwise the last command.
 * A later non-test command that actually ran and failed is mentioned after
 * the test notice. A later non-test command that timed out or otherwise threw
 * is appended there too, with the same unfinished clip and without an exit
 * code or a second evidence prefix. A later edit does not turn that follow-up
 * into a stale exit. No evidence means no notice. A fresh failed test, and a
 * finished non-test command that exited non-zero and still covers the current
 * files, may add a short redacted output clip. That clip may keep a mid-log
 * error line, same as a failed `ps` log. A command that timed out or otherwise
 * threw has no exit code. It says so, and may add the same kind of clip from
 * output captured before the throw. A command that no longer covers the
 * current files names the paths instead and omits that clip. The clip is
 * rebuilt for this request and is not a verdict.
 */
function verificationMessage(state: VerificationState | null | undefined): OaiMessage | null {
  const content = verificationNotice(state)
  if (!content) return null
  return { role: 'system', content }
}

/** Same tail length as the status-bar excerpt. Never the full log. */
const FAILURE_CLIP_CHARS = 180

/**
 * Room for `# +N` markers on a body that already fits. Flattening those
 * markers can pass the cap; cutting the tail there would drop the error.
 */
const FAILURE_CLIP_MARKER_SLACK = FAILURE_CLIP_CHARS

const FAILURE_CLIP_LABEL = 'Incomplete output clip, not the full log (exit code is the only verdict):'

/** Same clip, without calling a missing exit code the verdict. */
const UNFINISHED_CLIP_LABEL = 'Incomplete output clip, not the full log:'

function verificationNotice(state: VerificationState | null | undefined): string | null {
  if (!state?.lastTest && !state?.lastCommand) return null
  const test = state.lastTest
  if (test) {
    const notice = testEvidenceNotice(test)
    const later = laterFailedNonTest(test, state.lastCommand)
    return later ? `${notice} ${later}` : notice
  }
  const last = state.lastCommand
  if (!last) return null
  return commandEvidenceNotice(last)
}

function testEvidenceNotice(test: TestEvidence): string {
  const command = shownCommand(test.command)
  const unfinished = unfinishedNotice(command, test)
  if (unfinished) return unfinished
  if (!test.fresh) return staleTestNotice(command, test)
  if (test.code === 0) {
    return `${VERIFICATION_PREFIX}: the test command "${command}" passed with exit 0. This is current evidence that this test command passed.`
  }
  const verdict = `${VERIFICATION_PREFIX}: the test command "${command}" failed with exit ${shownExit(test.code)}. This is current evidence that this test command failed.`
  return withRanFailureClip(verdict, test)
}

/**
 * The existing stale sentences, plus the workspace-relative paths recorded after that run.
 * No recorded path means the run was already stale (dirty buffers); those files stay on the unsaved notice.
 */
function staleTestNotice(command: string, test: TestEvidence): string {
  const lead = `${VERIFICATION_PREFIX}: the test command "${command}" previously exited ${shownExit(test.code)}. That does not prove the current files, because files changed or unsaved buffers came after that run.`
  const rerun = `Re-run the project's test if you need current evidence.`
  const listed = listedStalePaths(test.stalePaths)
  if (!listed) {
    return `${lead} ${rerun} Unsaved editor buffers may be listed in the separate unsaved notice.`
  }
  return `${lead}\n${listed.shown}\n${rerun}${listed.omitted}`
}

const NOT_TEST_EVIDENCE = 'This is not a test command and is not test evidence.'

function commandEvidenceNotice(last: CommandEvidence): string {
  const command = shownCommand(last.command)
  const unfinished = unfinishedNotice(command, last)
  if (unfinished) return unfinished
  if (last.disposition === 'rejected' || last.disposition === 'aborted') {
    const how = last.disposition === 'rejected' ? 'rejected' : 'aborted'
    return `${VERIFICATION_PREFIX}: the command "${command}" was ${how} and did not complete. This is not test evidence.`
  }
  if (last.fresh === false) {
    const lead = `${VERIFICATION_PREFIX}: the command "${command}" previously exited ${shownExit(last.code)}. That does not prove the current files, because files changed or unsaved buffers came after that run.`
    return staleCommandNotice(lead, last)
  }
  const verdict = `${VERIFICATION_PREFIX}: the command "${command}" exited ${shownExit(last.code)}. ${NOT_TEST_EVIDENCE}`
  return withRanFailureClip(verdict, last)
}

/**
 * A later non-test after the recorded test. A ran failure, a timeout, or a
 * throw. Rejected, aborted, exit 0, and the test's own record stay out.
 * An unfinished follow-up is not a stale exit: there is no process exit code.
 */
function laterFailedNonTest(test: TestEvidence, last: CommandEvidence | null): string | null {
  if (!last || !(last.at > test.at)) return null
  if (isTestCommand(last.command, last.pytestSources)) return null
  const command = shownCommand(last.command)
  if (last.disposition === 'timedOut' || last.disposition === 'incomplete') {
    return laterUnfinishedNonTest(command, last)
  }
  if (last.disposition !== 'ran' || last.code === 0) return null
  if (last.fresh === false) {
    const lead = `The command "${command}" previously exited ${shownExit(last.code)}. That does not prove the current files, because files changed or unsaved buffers came after that run.`
    return staleCommandNotice(lead, last)
  }
  const verdict = `The command "${command}" exited ${shownExit(last.code)}. ${NOT_TEST_EVIDENCE}`
  return withRanFailureClip(verdict, last)
}

/** Same clip as `unfinishedNotice`, without a second evidence prefix or an exit code. */
function laterUnfinishedNonTest(command: string, record: CommandEvidence): string | null {
  const how = unfinishedHow(record)
  if (!how) return null
  const verdict = `The command "${command}" ${how}. ${NOT_TEST_EVIDENCE}`
  return withUnfinishedClip(verdict, record)
}

/**
 * The same stale sentences as a test, for a finished command that no longer covers the files.
 * No recorded path means the run was already stale (dirty buffers); those files stay on the unsaved notice.
 * No failure clip: the old output does not describe the current files.
 */
function staleCommandNotice(lead: string, last: CommandEvidence): string {
  const listed = listedStalePaths(last.stalePaths)
  if (!listed) {
    return `${lead} ${NOT_TEST_EVIDENCE} Unsaved editor buffers may be listed in the separate unsaved notice.`
  }
  return `${lead}\n${listed.shown}\n${NOT_TEST_EVIDENCE}${listed.omitted}`
}

/** De-duplicated, then sorted. Longer than the cap keeps a head, `# +N`, and a short tail. */
function listedStalePaths(paths: readonly string[] | undefined): { shown: string; omitted: string } | null {
  const unique = [...new Set(paths ?? [])].sort()
  if (unique.length === 0) return null
  const omitted = unique.length > UNSAVED_PATH_LIMIT
    ? ' The # +N line counts paths left out of this list.'
    : ''
  return { shown: formatPathList(unique), omitted }
}

function withRanFailureClip(verdict: string, record: CommandEvidence): string {
  if (record.disposition !== 'ran' || record.code === 0) return verdict
  const clip = failedOutputClip(record.outputExcerpt)
  if (!clip) return verdict
  return `${verdict} ${FAILURE_CLIP_LABEL} ${clip}`
}

function unfinishedHow(record: CommandEvidence): string | null {
  if (record.disposition === 'timedOut') return 'timed out and did not complete'
  if (record.disposition === 'incomplete') return 'did not complete'
  return null
}

/**
 * A safety-cap timeout, or any other exec throw. Not an abort, and not an exit code.
 * The clip is the captured output only, redacted and shortened the same way as a failure.
 */
function unfinishedNotice(command: string, record: CommandEvidence): string | null {
  const how = unfinishedHow(record)
  if (!how) return null
  const verdict = `${VERIFICATION_PREFIX}: the command "${command}" ${how}. This is not evidence the tests passed.`
  return withUnfinishedClip(verdict, record)
}

function withUnfinishedClip(verdict: string, record: CommandEvidence): string {
  const clip = failedOutputClip(record.outputExcerpt)
  if (!clip) return verdict
  return `${verdict} ${UNFINISHED_CLIP_LABEL} ${clip}`
}

/**
 * Redact, then keep a short clip. Empty after redaction means no clip section.
 * A body that already fits stays whole, markers included, so a slightly long
 * `# +N` cannot drop the error. A longer log keeps failure lines the same way
 * as `clipFailedPs`, or the tail when that omitted middle has none.
 */
function failedOutputClip(excerpt: string): string | null {
  const redacted = redactSecrets(excerpt).replace(/\r\n?/g, '\n').trim()
  if (!redacted) return null
  const flat = redacted.replace(/\s+/g, ' ').trim()
  if (!flat) return null
  if (flat.length <= FAILURE_CLIP_CHARS) return flat
  if (clipBodyLength(redacted) <= FAILURE_CLIP_CHARS && flat.length <= FAILURE_CLIP_CHARS + FAILURE_CLIP_MARKER_SLACK) {
    return flat
  }
  const kept = clipFailedWithin(redacted, FAILURE_CLIP_CHARS)
  if (kept !== null) {
    const keptFlat = kept.replace(/\s+/g, ' ').trim()
    if (keptFlat) return keptFlat
  }
  return `…${flat.slice(-(FAILURE_CLIP_CHARS - 1))}`
}

/** Kept text only. A whole line `# +N` is a marker, not body, same as `ps`. */
function clipBodyLength(text: string): number {
  const groups: string[][] = []
  let current: string[] = []
  for (const line of text.split('\n')) {
    if (/^# \+\d+$/.test(line)) {
      groups.push(current)
      current = []
    } else {
      current.push(line)
    }
  }
  groups.push(current)
  let chars = 0
  for (const group of groups) {
    if (group.length === 0) continue
    chars += group.join('\n').length
  }
  return chars
}

function shownExit(code: number): string {
  return Number.isFinite(code) ? String(code) : 'unknown'
}

function shownCommand(command: string): string {
  const flat = redactEmbeddedData(command).replace(/\s+/g, ' ').trim().replaceAll('"', "'")
  const shown = flat || '(empty command)'
  const max = 120
  return shown.length <= max ? shown : `${shown.slice(0, max)}…`
}

function positive(value: number | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  return value
}

function countTurns(messages: readonly OaiMessage[]): number {
  let turns = 0
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message || message.role === 'system') continue
    turns += 1
    if (message.role === 'assistant' && message.tool_calls?.length) {
      while (messages[index + 1]?.role === 'tool') index += 1
    }
  }
  return turns
}

function textOf(content: OaiMessage['content']): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
}

function imageCount(content: OaiMessage['content']): number {
  if (!Array.isArray(content)) return 0
  return content.filter((part) => part.type === 'image_url' && part.image_url.url).length
}

/** Notes are prepended as `sel` / `file` / `missing`, then a blank line, then the ask. */
function askText(text: string): string {
  const split = text.split('\n\n')
  if (split.length < 2) return text
  const head = split[0] ?? ''
  if (/^(sel |file |missing )/.test(head)) return split.slice(1).join('\n\n')
  return text
}

function clip(text: string, max = 28): string {
  const flat = text.replace(/\s+/g, ' ').trim().replace(/data:[^\s]+/gi, '[图片]')
  if (!flat) return ''
  if (flat.length <= max) return flat
  return `${flat.slice(0, max)}…`
}
