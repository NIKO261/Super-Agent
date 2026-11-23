import { splitLines } from '../ax/text'
import type { VerificationState } from '../model/verification'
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
  /** Estimated tokens of the fitted payload, including the system prompt and any omission or verification notice. */
  estimatedTokens: number
  contextWindow: number
  /** Earlier non-system messages removed so the prompt fits the context window. */
  droppedMessages: number
  /** Dropped groups. A tool call and its results count as one turn. */
  droppedTurns: number
  kept: PreviewLine[]
}

const OMISSION_PREFIX = 'Earlier conversation was omitted to fit the context window'
const VERIFICATION_PREFIX = 'Current verification evidence'

const ROLE_LABEL: Record<string, string> = {
  system: '系统',
  user: '用户',
  assistant: '助手',
  tool: '工具',
}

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
    if (mention.content == null) {
      notes.push(`missing ${mention.path}`)
      continue
    }
    const lines = splitLines(mention.content)
    notes.push(lines.length <= 80 ? `file ${mention.path}\n${mention.content}` : `file ${mention.path} ${lines.length}L`)
  }
  return notes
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
 * When that drops earlier turns, a system notice says so. When this session has
 * last-test or last-command evidence, a separate system notice describes it.
 * Both notices are rebuilt for this request only and are not written into the
 * session transcript. The stable system prompt stays the first message.
 */
export function fittedPayload(
  transcript: readonly OaiMessage[],
  mode: PromptMode,
  contextWindow?: number,
  verification?: VerificationState | null,
): OaiMessage[] {
  const budget = promptBudget(contextWindow ?? 32_768)
  const full: OaiMessage[] = [{ role: 'system', content: systemPrompt(mode) }, ...transcript]
  const evidence = verificationMessage(verification)
  const reserved = evidence ? estimateMessages([evidence]) : 0
  const fitted = fitMessages(full, Math.max(1, budget - reserved))
  const dropped = droppedCounts(full, fitted)
  const history = dropped.messages <= 0 && dropped.turns <= 0 ? fitted : withOmissionNotice(full, fitted, budget, reserved)
  return evidence ? placeAfterLeadingSystems(history, evidence) : history
}

export function roleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role
}

export function messageLabel(message: OaiMessage): string {
  if (message.role === 'system') {
    const text = textOf(message.content)
    if (text.startsWith(OMISSION_PREFIX)) return '上下文说明'
    if (text.startsWith(VERIFICATION_PREFIX)) return '验证证据'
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
}): RequestPreview {
  const mode = input.mode ?? (wantsFrontend(input.user) ? 'frontend' : 'default')
  const contextWindow = positive(input.contextWindow) ?? 32_768
  const pending = pendingTranscript(input.transcript, input.user, input.images, input.model)
  const payload = fittedPayload(pending, mode, contextWindow, input.verification)
  const before = pending.filter((message) => message.role !== 'system')
  const after = payload.filter((message) => message.role !== 'system')
  return {
    estimatedTokens: estimateMessages(payload),
    contextWindow,
    droppedMessages: before.length - after.length,
    droppedTurns: countTurns(before) - countTurns(after),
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
  return `估计 ${formatTokens(preview.estimatedTokens)} / 上下文 ${formatTokens(preview.contextWindow)} · ${dropped}`
}

/**
 * The omission notice has to fit in the same prompt budget, alongside a
 * verification notice when `reserved` is that notice's token cost. If the
 * first fit left too little slack, fit again with both reserved. The newest
 * turn and image groups still stay; only older turns can leave. Counts are
 * taken from the fit that is actually sent, so a second pass can name a few
 * more dropped turns.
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
