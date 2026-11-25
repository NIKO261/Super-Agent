import { clipLine, splitLines } from '../ax/text'
import type { VerificationState } from '../model/verification'
import { activeLimit, budgetNotice, BUDGET_NOTICE_PREFIX, type RequestBudget } from './budget'
import { TOOL_ROUND_NOTICE_PREFIX, toolRoundNotice, type ToolRoundBudget } from './rounds'
import { UNSAVED_NOTICE_PREFIX, unsavedNotice } from './unsaved'
import { supportsVision } from './catalog'
import { userContentParts } from './images'
import type { OaiMessage } from './openai'
import { systemPrompt, wantsFrontend, type PromptMode } from './prompt'
import { estimateMessages, fitMessages, formatTokens, promptBudget } from './usage'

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
const TRUNCATION_PREFIX = 'Older tool results were truncated to fit the context window'
const VERIFICATION_PREFIX = 'Current verification evidence'

/**
 * Characters of an older tool result kept when the unshortened fit would
 * drop earlier turns. Split evenly into a head and a tail so a log header and
 * a trailing summary can both survive. `# +N` is the number of characters
 * left out between them (JavaScript `string.length`). This excerpt is rebuilt
 * for the request only. It does not change Ax command caps.
 */
export const TOOL_RESULT_KEEP_CHARS = 1_600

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
 * first (head, `# +N`, tail) so more of the conversation can stay. Shortened
 * text is a copy for this request only. When turns are still dropped, a system
 * notice says so. When any older tool result was shortened, a system notice
 * says those results are incomplete. When this session has last-test or
 * last-command evidence, a separate system notice describes it. When editor
 * buffers are dirty, a separate system notice lists those paths. A tool-round
 * notice always names this round in the current stretch and how many tool
 * rounds may follow. When a request or token cap is active, a budget notice
 * says what remains. Notices are rebuilt for this request and are not written
 * into the session transcript. The stable system prompt stays the first message.
 */
export function fittedPayload(
  transcript: readonly OaiMessage[],
  mode: PromptMode,
  contextWindow?: number,
  verification?: VerificationState | null,
  budget?: RequestBudget | null,
  toolRound?: ToolRoundBudget | null,
  unsavedPaths?: readonly string[] | null,
): OaiMessage[] {
  return fitForRequest(transcript, mode, contextWindow, verification, budget, toolRound, unsavedPaths).messages
}

function fitForRequest(
  transcript: readonly OaiMessage[],
  mode: PromptMode,
  contextWindow: number | undefined,
  verification: VerificationState | null | undefined,
  budget: RequestBudget | null | undefined,
  toolRound: ToolRoundBudget | null | undefined,
  unsavedPaths: readonly string[] | null | undefined,
): { messages: OaiMessage[]; shortenedToolResults: number } {
  const windowBudget = promptBudget(contextWindow ?? 32_768)
  const full: OaiMessage[] = [{ role: 'system', content: systemPrompt(mode) }, ...transcript]
  const evidence = verificationMessage(verification)
  const verificationCost = evidence ? estimateMessages([evidence]) : 0
  const unsaved = unsavedMessage(unsavedPaths)
  const unsavedCost = unsaved ? estimateMessages([unsaved]) : 0
  const rounds = roundNoticeMessage(toolRound)
  const roundsCost = estimateMessages([rounds])
  const limits = activeBudget(budget)
  const fit = (extraReserved: number) => fitHistory(full, evidence, unsaved, rounds, windowBudget, verificationCost + unsavedCost + roundsCost + extraReserved)

  let fitted = fit(0)
  if (!limits) return fitted

  // The notice names its own prompt size, so reserve that cost and correct once
  // if the first wording does not fit the same prompt budget.
  let payload = attachBudgetNotice(fitted.messages, limits)
  let reserved = estimateMessages(payload) - estimateMessages(fitted.messages)
  if (reserved > 0 && estimateMessages(payload) > windowBudget) {
    fitted = fit(reserved)
    payload = attachBudgetNotice(fitted.messages, limits)
    const adjusted = estimateMessages(payload) - estimateMessages(fitted.messages)
    if (adjusted !== reserved && estimateMessages(payload) > windowBudget) {
      fitted = fit(adjusted)
      payload = attachBudgetNotice(fitted.messages, limits)
    }
  }
  return { messages: payload, shortenedToolResults: fitted.shortenedToolResults }
}

function fitHistory(
  full: OaiMessage[],
  evidence: OaiMessage | null,
  unsaved: OaiMessage | null,
  rounds: OaiMessage,
  budget: number,
  reservedNotices: number,
): { messages: OaiMessage[]; shortenedToolResults: number } {
  const seal = (history: OaiMessage[]) => placeAfterLeadingSystems(withUnsaved(withEvidence(history, evidence), unsaved), rounds)
  const room = Math.max(1, budget - reservedNotices)
  const fitted = fitMessages(full, room)
  const dropped = droppedCounts(full, fitted)
  if (dropped.messages <= 0 && dropped.turns <= 0) {
    return { messages: seal(fitted), shortenedToolResults: 0 }
  }

  const shrunk = shrinkOlderToolResults(full)
  if (shrunk.shortened === 0) {
    const history = withOmissionNotice(full, fitted, budget, reservedNotices)
    return { messages: seal(history), shortenedToolResults: 0 }
  }

  const truncation = truncationNotice()
  const reserved = reservedNotices + estimateMessages([truncation])
  const shrunkFitted = fitMessages(shrunk.messages, Math.max(1, budget - reserved))
  const shrunkDropped = droppedCounts(shrunk.messages, shrunkFitted)
  const history = shrunkDropped.messages <= 0 && shrunkDropped.turns <= 0
    ? shrunkFitted
    : withOmissionNotice(shrunk.messages, shrunkFitted, budget, reserved)
  return {
    messages: seal(placeAfterLeadingSystems(history, truncation)),
    shortenedToolResults: shrunk.shortened,
  }
}

export function roleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role
}

export function messageLabel(message: OaiMessage): string {
  if (message.role === 'system') {
    const text = textOf(message.content)
    if (text.startsWith(OMISSION_PREFIX)) return '上下文说明'
    if (text.startsWith(TRUNCATION_PREFIX)) return '工具节选'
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
 * the tool-round notice, and truncation when older tool results were shortened). If the first fit left too little slack,
 * fit again with that cost reserved. The newest turn and image groups still
 * stay; only older turns can leave. Counts are taken from the fit that is
 * actually sent, so a second pass can name a few more dropped turns.
 */
function withOmissionNotice(full: OaiMessage[], first: OaiMessage[], budget: number, reserved = 0): OaiMessage[] {
  let fitted = first
  let notice = omissionNotice(droppedCounts(full, fitted))
  let room = Math.max(1, budget - reserved)
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const cost = estimateMessages([notice]) + reserved
    if (estimateMessages(fitted) + cost <= budget) break
    const next = Math.max(1, budget - cost)
    if (next >= room) break
    room = next
    fitted = fitMessages(full, next)
    const dropped = droppedCounts(full, fitted)
    if (dropped.messages <= 0 && dropped.turns <= 0) return fitted
    notice = omissionNotice(dropped)
  }
  return placeNotice(fitted, notice)
}

function omissionNotice(dropped: { messages: number; turns: number }): OaiMessage {
  const counts = [
    dropped.turns > 0 ? counted(dropped.turns, 'turn') : '',
    dropped.messages > 0 ? counted(dropped.messages, 'message') : '',
  ].filter(Boolean).join(', ')
  return {
    role: 'system',
    content: `${OMISSION_PREFIX}: ${counts}. You do not have that earlier history. Do not assume what you said or did. Re-read files or ask if you need it. The latest user message and the messages that remain are what you have.`,
  }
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
 * The most recent group that includes a tool result stays complete, including
 * a mid-turn resume whose last messages are the tool call and its results.
 * Older tool results are copied only when a head and tail are actually shorter.
 */
function shrinkOlderToolResults(messages: readonly OaiMessage[]): { messages: OaiMessage[]; shortened: number } {
  const protectedTools = latestToolResults(messages)
  let shortened = 0
  const next = messages.map((message) => {
    if (message.role !== 'tool' || protectedTools.has(message)) return message
    const shrunk = shrinkToolMessage(message)
    if (shrunk === message) return message
    shortened += 1
    return shrunk
  })
  return shortened === 0 ? { messages: messages as OaiMessage[], shortened: 0 } : { messages: next, shortened }
}

function latestToolResults(messages: readonly OaiMessage[]): Set<OaiMessage> {
  const nonSystem = messages.filter((message) => message.role !== 'system')
  let current: OaiMessage[] | null = null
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
      if (group.some((item) => item.role === 'tool')) current = group
      continue
    }
    if (message.role === 'tool') current = [message]
  }
  const kept = new Set<OaiMessage>()
  for (const message of current ?? []) {
    if (message.role === 'tool') kept.add(message)
  }
  return kept
}

function shrinkToolMessage(message: OaiMessage): OaiMessage {
  const content = message.content
  if (typeof content === 'string') {
    const next = shrinkToolText(content)
    if (next === content) return message
    return { ...message, content: next }
  }
  if (!Array.isArray(content)) return message
  let changed = false
  const parts = content.map((part) => {
    if (part.type !== 'text') return part
    const next = shrinkToolText(part.text)
    if (next === part.text) return part
    changed = true
    return { ...part, text: next }
  })
  if (!changed) return message
  return { ...message, content: parts }
}

function shrinkToolText(text: string): string {
  if (text.length <= TOOL_RESULT_KEEP_CHARS) return text
  const omitted = text.length - TOOL_RESULT_KEEP_CHARS
  const marker = `\n# +${omitted}\n`
  if (TOOL_RESULT_KEEP_CHARS + marker.length >= text.length) return text
  const headChars = Math.ceil(TOOL_RESULT_KEEP_CHARS / 2)
  const tailChars = TOOL_RESULT_KEEP_CHARS - headChars
  return `${text.slice(0, headChars)}${marker}${text.slice(text.length - tailChars)}`
}

function truncationNotice(): OaiMessage {
  return {
    role: 'system',
    content: `${TRUNCATION_PREFIX}. They are incomplete. Do not treat them as the full output. Re-run the tool if you need the missing part.`,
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
 * Same priority as the status bar: the last real test run, otherwise the last
 * command. No evidence means no notice. Output excerpts stay out.
 */
function verificationMessage(state: VerificationState | null | undefined): OaiMessage | null {
  const content = verificationNotice(state)
  if (!content) return null
  return { role: 'system', content }
}

function verificationNotice(state: VerificationState | null | undefined): string | null {
  if (!state?.lastTest && !state?.lastCommand) return null
  const test = state.lastTest
  if (test) {
    const command = shownCommand(test.command)
    if (!test.fresh) {
      return `${VERIFICATION_PREFIX}: the test command "${command}" previously exited ${shownExit(test.code)}. That does not prove the current files, because files changed or unsaved buffers came after that run. Re-run the project's test if you need current evidence.`
    }
    if (test.code === 0) {
      return `${VERIFICATION_PREFIX}: the test command "${command}" passed with exit 0. This is current evidence that this test command passed.`
    }
    return `${VERIFICATION_PREFIX}: the test command "${command}" failed with exit ${shownExit(test.code)}. This is current evidence that this test command failed.`
  }
  const last = state.lastCommand
  if (!last) return null
  const command = shownCommand(last.command)
  if (last.disposition === 'rejected' || last.disposition === 'aborted') {
    const how = last.disposition === 'rejected' ? 'rejected' : 'aborted'
    return `${VERIFICATION_PREFIX}: the command "${command}" was ${how} and did not complete. This is not test evidence.`
  }
  return `${VERIFICATION_PREFIX}: the command "${command}" exited ${shownExit(last.code)}. This is not a test command and is not test evidence.`
}

function shownExit(code: number): string {
  return Number.isFinite(code) ? String(code) : 'unknown'
}

function shownCommand(command: string): string {
  const flat = command.replace(/data:[^\s]+/gi, '[data]').replace(/\s+/g, ' ').trim().replaceAll('"', "'")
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
