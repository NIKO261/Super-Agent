import { AX_TOOL, rewriteSystem } from './prompt'
import { estimateUsage, parseUsage, readModels, type ContentPart, type RemoteModel, type TokenUsage } from './usage'

export type { RemoteModel, TokenUsage }

export type OaiToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type OaiMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | ContentPart[] | null
  tool_calls?: OaiToolCall[]
  tool_call_id?: string
}

export type Settings = {
  baseUrl: string
  model: string
  apiKey: string
  contextWindow?: number
  /** Chat completions allowed in one user turn. Empty, 0, or unset means no limit. */
  maxRequests?: number
  /** Session prompt + completion tokens. Empty, 0, or unset means no limit. */
  maxSessionTokens?: number
}

export type AssistantDraft = {
  content: string
  toolCalls: OaiToolCall[]
  usage: TokenUsage
  seconds: number
}

type ToolDelta = {
  index?: number
  id?: string
  function?: { name?: string; arguments?: string }
}

export function endpoint(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}/${path}`
}

export function applyToolDelta(calls: Map<number, OaiToolCall>, delta: ToolDelta) {
  let index = delta.index ?? 0
  if (delta.index === undefined && delta.id) {
    // Some servers omit `index`. A new id then means a new call, not more arguments for the last one.
    const known = [...calls.entries()].find(([, call]) => call.id === delta.id)
    index = known ? known[0] : calls.size
  } else if (delta.index === undefined && calls.size > 0) {
    index = calls.size - 1
  }
  const current = calls.get(index) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } }
  if (delta.id) current.id = delta.id
  if (delta.function?.name) current.function.name += delta.function.name
  if (delta.function?.arguments) current.function.arguments += delta.function.arguments
  calls.set(index, current)
}

/** Tuned down in tests. `chat` and `rewrite` share it: network errors and 408/425/429/5xx, never after text has streamed, never after abort, and never for a context-overflow rejection. */
export const retryPolicy = { retries: 2, baseMs: 700 }

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504])

function isTransient(error: unknown): boolean {
  if (!(error instanceof ModelError)) return false
  return error.status === undefined ? error.network : RETRYABLE.has(error.status)
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done)
  })
}

/**
 * One completion. Streaming is tried first; a 400 that only rejects streaming
 * falls back to one plain request of the same messages. That pair is one attempt.
 * Transient failures retry the whole attempt. Text that already streamed, an abort,
 * and a context overflow do not. A 500 that only mentions context length still retries.
 * Provider usage from each reported attempt is summed. A failed attempt with none is
 * not estimated. A successful body that omits usage is estimated, as a single success is.
 */
export async function chat(
  settings: Settings,
  messages: OaiMessage[],
  signal: AbortSignal,
  onDelta: (text: string) => void,
): Promise<AssistantDraft> {
  let spent: TokenUsage | null = null
  let spentSeconds = 0
  const counted = new WeakSet<object>()
  const remember = (error: unknown, started: number) => {
    if (!(error instanceof ModelError) || !error.usage || counted.has(error)) return
    counted.add(error)
    spent = addUsage(spent, error.usage)
    spentSeconds += elapsed(started, 0)
  }
  for (let attempt = 0; ; attempt += 1) {
    let streamed = false
    let started = performance.now()
    try {
      try {
        const draft = await chatStream(settings, messages, signal, (text) => {
          streamed = true
          onDelta(text)
        })
        return includeSpent(draft, spent, spentSeconds)
      } catch (error) {
        // Servers that reject streaming get one plain completion of the same messages.
        // A context overflow is left for the caller, which refits a smaller prompt once.
        if (error instanceof ModelError && error.retryPlain && !streamed && !isContextOverflowError(error)) {
          remember(error, started)
          started = performance.now()
          const draft = await chatOnce(settings, messages, signal)
          return includeSpent(draft, spent, spentSeconds)
        }
        throw error
      }
    } catch (error) {
      remember(error, started)
      if (streamed || signal.aborted || attempt >= retryPolicy.retries || !isTransient(error)) {
        throw chargeError(error, spent, spentSeconds)
      }
      await pause(retryPolicy.baseMs * (attempt + 1), signal)
      if (signal.aborted) throw chargeError(error, spent, spentSeconds)
    }
  }
}

/** fetch, with connection failures turned into a ModelError the UI can explain. Aborts pass through. */
async function send(settings: Settings, path: string, init: RequestInit & { signal: AbortSignal }): Promise<Response> {
  try {
    return await fetch(endpoint(settings.baseUrl, path), init)
  } catch (error) {
    if (init.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error
    const reason = error instanceof Error ? error.message : 'network error'
    throw new ModelError(`cannot reach ${settings.baseUrl} (${reason})`, undefined, false, true)
  }
}

/** Reasoning models inline `<think>…</think>`. It is not part of the answer or of the code to write. */
export function stripThink(text: string): string {
  const closed = text.replace(/<think>[\s\S]*?<\/think>\s*/g, '')
  const open = closed.indexOf('<think>')
  return (open >= 0 ? closed.slice(0, open) : closed).replace(/^\s+/, '')
}

function errorDetail(body: string, status: number): string {
  return readErrorBody(body, status).detail
}

function readErrorBody(body: string, status: number): { detail: string; usage: TokenUsage | null } {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string }
    const message = typeof parsed.error === 'string' ? parsed.error : (parsed.error?.message ?? parsed.message)
    const usage = parseUsage(parsed)
    if (message) return { detail: `${message} (HTTP ${status})`, usage }
    return { detail: body.trim().slice(0, 300) || `HTTP ${status}`, usage }
  } catch {
    return { detail: body.trim().slice(0, 300) || `HTTP ${status}`, usage: null }
  }
}

/**
 * Phrases OpenAI-compatible servers, DeepSeek, and Ollama use when the prompt
 * does not fit the context window. Close variants stay in this list so an
 * unrelated 400 ("stream unsupported", invalid JSON, a missing model) does not.
 */
const CONTEXT_OVERFLOW_TEXT = /context[\s_-]?length|context[\s_-]?window|context[\s_-]?size|too many tokens|maximum context|prompt(?: is)? too long|exceeds? the context|exceeds? the model'?s context|token limit|max_tokens|requested too many tokens/i

/**
 * True when this failure is the prompt overflowing the model context.
 * HTTP 413 always counts. HTTP 400 and a stream error with no status count
 * only when the message says so. 401, 403, 404, 429, and other statuses do not,
 * even if the wording matches.
 */
export function isContextOverflowError(error: unknown): error is ModelError {
  if (!(error instanceof ModelError)) return false
  if (error.status === 413) return true
  if (error.status !== undefined && error.status !== 400) return false
  return CONTEXT_OVERFLOW_TEXT.test(error.message)
}

export async function listModels(settings: Settings, signal: AbortSignal): Promise<RemoteModel[]> {
  const response = await send(settings, 'models', { headers: headers(settings), signal })
  if (!response.ok) throw new ModelError(errorDetail(await response.text(), response.status), response.status)
  return readModels(await response.json())
}

export class ModelError extends Error {
  retryPlain: boolean
  status?: number
  network: boolean
  /** Provider usage on a rejected completion. Chat and rewrite replace this with the sum of reported attempts. */
  usage?: TokenUsage
  /** Seconds covering the attempts included in `usage`. */
  seconds?: number
  constructor(message: string, status?: number, retryPlain = false, network = false, usage?: TokenUsage | null) {
    super(message)
    this.status = status
    this.retryPlain = retryPlain
    this.network = network
    if (usage) this.usage = usage
  }
}

async function chatStream(
  settings: Settings,
  messages: OaiMessage[],
  signal: AbortSignal,
  onDelta: (text: string) => void,
): Promise<AssistantDraft> {
  const started = performance.now()
  const response = await send(settings, 'chat/completions', {
    method: 'POST',
    headers: headers(settings),
    body: JSON.stringify({
      model: settings.model,
      messages,
      tools: [AX_TOOL],
      temperature: 0.2,
      stream: true,
      stream_options: { include_usage: true },
    }),
    signal,
  })
  if (!response.ok) {
    const failure = readErrorBody(await response.text(), response.status)
    throw new ModelError(failure.detail, response.status, response.status === 400, false, failure.usage)
  }
  if (!response.body) throw new ModelError('empty response', response.status, true)
  const calls = new Map<number, OaiToolCall>()
  let content = ''
  let reported: TokenUsage | null = null
  let firstToken = 0
  let sawEvent = false
  await readSse(response, (data) => {
    if (data === '[DONE]') return
    let json: { error?: { message?: string } | string; choices?: { delta?: { content?: string; tool_calls?: ToolDelta[] } }[] }
    try {
      json = JSON.parse(data)
    } catch {
      return // keep-alive noise or a truncated chunk; the rest of the stream is still good
    }
    if (json.error) {
      const message = typeof json.error === 'string' ? json.error : (json.error.message ?? 'stream error')
      throw new ModelError(message, undefined, !sawEvent, false, parseUsage(json) ?? reported)
    }
    sawEvent = true
    reported = parseUsage(json) ?? reported
    const delta = json.choices?.[0]?.delta
    if (delta?.content) {
      if (!firstToken) firstToken = performance.now()
      content += delta.content
      const visible = stripThink(content)
      if (visible) onDelta(visible)
    }
    for (const tool of delta?.tool_calls ?? []) applyToolDelta(calls, tool)
  })
  const toolCalls = [...calls.values()].filter((call) => call.function.name)
  const seconds = elapsed(started, firstToken)
  const answer = stripThink(content)
  const usage = reported ?? estimateUsage(messages, content, toolCalls.map((call) => call.function.arguments).join(''))
  return { content: answer, toolCalls, usage, seconds }
}

async function chatOnce(settings: Settings, messages: OaiMessage[], signal: AbortSignal): Promise<AssistantDraft> {
  const started = performance.now()
  const response = await send(settings, 'chat/completions', {
    method: 'POST',
    headers: headers(settings),
    body: JSON.stringify({ model: settings.model, messages, tools: [AX_TOOL], temperature: 0.2, stream: false }),
    signal,
  })
  if (!response.ok) {
    const failure = readErrorBody(await response.text(), response.status)
    throw new ModelError(failure.detail, response.status, false, false, failure.usage)
  }
  const body = (await response.json()) as {
    choices?: { message?: { content?: string | null; tool_calls?: OaiToolCall[] } }[]
  }
  const message = body.choices?.[0]?.message
  const raw = message?.content ?? ''
  const content = stripThink(raw)
  const toolCalls = message?.tool_calls ?? []
  const seconds = elapsed(started, 0)
  const usage = parseUsage(body) ?? estimateUsage(messages, raw, toolCalls.map((call) => call.function.arguments).join(''))
  return { content, toolCalls, usage, seconds }
}

function elapsed(started: number, firstToken: number): number {
  const origin = firstToken || started
  return Math.max((performance.now() - origin) / 1000, 0.05)
}

async function readSse(response: Response, onData: (data: string) => void) {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const parts = buffer.split('\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) feed(part, onData)
  }
  buffer += decoder.decode()
  feed(buffer, onData) // a server may close without a final newline
}

function feed(part: string, onData: (data: string) => void) {
  const line = part.trim()
  if (!line.startsWith('data:')) return
  const data = line.slice(5).trim()
  if (data) onData(data)
}

function headers(settings: Settings): Headers {
  const result = new Headers({ 'Content-Type': 'application/json' })
  if (settings.apiKey.trim()) result.set('Authorization', `Bearer ${settings.apiKey.trim()}`)
  return result
}

/** The exact payload `rewrite` posts. Inline budget estimates this, and nothing else. */
export function rewriteMessages(file: string, selection: string, instruction: string): OaiMessage[] {
  return [
    {
      role: 'system',
      content: rewriteSystem(file, instruction),
    },
    { role: 'user', content: `File: ${file}\nInstruction: ${instruction}\nSelection:\n${selection}` },
  ]
}

export type RewriteResult = {
  text: string
  /** Reported usage from every attempt, plus an estimate only for a successful body that omitted usage. */
  usage: TokenUsage
  seconds: number
  /** Provider-reported usage across attempts. Null when none of them included it. */
  billed: TokenUsage | null
}

type SpentUsage = { usage: TokenUsage; seconds: number }

/** Abort errors are not ModelErrors, so a billed attempt before the abort is kept here. */
const spentOnError = new WeakMap<object, SpentUsage>()

function addUsage(left: TokenUsage | null, right: TokenUsage): TokenUsage
function addUsage(left: TokenUsage | null, right: TokenUsage | null): TokenUsage | null
function addUsage(left: TokenUsage | null, right: TokenUsage | null): TokenUsage | null {
  if (!left) return right
  if (!right) return left
  return {
    promptTokens: left.promptTokens + right.promptTokens,
    completionTokens: left.completionTokens + right.completionTokens,
    cachedTokens: left.cachedTokens + right.cachedTokens,
    cacheKnown: left.cacheKnown && right.cacheKnown,
    estimated: left.estimated || right.estimated,
  }
}

function chargeError(error: unknown, spent: TokenUsage | null, seconds: number): unknown {
  if (!spent) return error
  if (error instanceof ModelError) {
    error.usage = spent
    error.seconds = seconds
    return error
  }
  if (typeof error === 'object' && error) spentOnError.set(error, { usage: spent, seconds })
  return error
}

function includeSpent(draft: AssistantDraft, spent: TokenUsage | null, spentSeconds: number): AssistantDraft {
  if (!spent) return draft
  return {
    ...draft,
    usage: addUsage(spent, draft.usage),
    seconds: spentSeconds + draft.seconds,
  }
}

/** Provider usage a chat or rewrite already spent, including attempts before an abort. */
export function reportedSpentUsage(error: unknown): SpentUsage | null {
  if (error instanceof ModelError) {
    if (!error.usage) return null
    return { usage: error.usage, seconds: error.seconds && error.seconds > 0 ? error.seconds : 0.05 }
  }
  if (typeof error === 'object' && error) return spentOnError.get(error) ?? null
  return null
}

/** Rewrite name for `reportedSpentUsage`. */
export function reportedRewriteUsage(error: unknown): SpentUsage | null {
  return reportedSpentUsage(error)
}

function stopRewrite(error: unknown, attempt: number, signal: AbortSignal): boolean {
  return signal.aborted || attempt >= retryPolicy.retries || isContextOverflowError(error) || !isTransient(error)
}

/**
 * Non-streaming completion at temperature 0, with no tools.
 * Transient failures use the same retry policy as `chat`.
 * Context overflow, abort, and an empty reply are not retried.
 * A failed attempt with no provider usage is not estimated.
 */
export async function rewrite(
  settings: Settings,
  file: string,
  selection: string,
  instruction: string,
  signal: AbortSignal,
): Promise<RewriteResult> {
  const messages = rewriteMessages(file, selection, instruction)
  const payload = JSON.stringify({ model: settings.model, temperature: 0, messages })
  let spent: TokenUsage | null = null
  let spentSeconds = 0
  for (let attempt = 0; ; attempt += 1) {
    const started = performance.now()
    try {
      const response = await send(settings, 'chat/completions', {
        method: 'POST',
        headers: headers(settings),
        body: payload,
        signal,
      })
      if (!response.ok) {
        const failure = readErrorBody(await response.text(), response.status)
        throw new ModelError(failure.detail, response.status, false, false, failure.usage)
      }
      const body = (await response.json()) as { choices?: { message?: { content?: string | null } }[] }
      const raw = body.choices?.[0]?.message?.content ?? ''
      const text = stripFence(stripThink(raw))
      const reported = parseUsage(body)
      // An empty reply must never replace the user's selection with nothing.
      if (!text.trim()) throw new ModelError('the model returned an empty rewrite', undefined, false, false, reported)
      const attemptUsage = reported ?? estimateUsage(messages, text)
      return {
        text,
        usage: addUsage(spent, attemptUsage),
        seconds: spentSeconds + elapsed(started, 0),
        billed: addUsage(spent, reported),
      }
    } catch (error) {
      const billed = error instanceof ModelError ? (error.usage ?? null) : null
      if (billed) {
        spent = addUsage(spent, billed)
        spentSeconds += elapsed(started, 0)
      }
      if (stopRewrite(error, attempt, signal)) throw chargeError(error, spent, spentSeconds)
      await pause(retryPolicy.baseMs * (attempt + 1), signal)
      if (signal.aborted) throw chargeError(error, spent, spentSeconds)
    }
  }
}

export function stripFence(text: string): string {
  const trimmed = text.trim()
  const match = /^```[a-zA-Z0-9]*\n([\s\S]*?)\n```$/.exec(trimmed)
  return match?.[1] ?? trimmed
}
