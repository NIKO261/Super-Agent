import { AX_TOOL } from './prompt'

export type OaiToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type OaiMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: OaiToolCall[]
  tool_call_id?: string
}

export type Settings = {
  baseUrl: string
  model: string
  apiKey: string
}

export type AssistantDraft = {
  content: string
  toolCalls: OaiToolCall[]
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
  const index = delta.index ?? 0
  const current = calls.get(index) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } }
  if (delta.id) current.id = delta.id
  if (delta.function?.name) current.function.name += delta.function.name
  if (delta.function?.arguments) current.function.arguments += delta.function.arguments
  calls.set(index, current)
}

export async function chat(
  settings: Settings,
  messages: OaiMessage[],
  signal: AbortSignal,
  onDelta: (text: string) => void,
): Promise<AssistantDraft> {
  try {
    return await chatStream(settings, messages, signal, onDelta)
  } catch (error) {
    if (error instanceof ModelError && error.retryPlain) return chatOnce(settings, messages, signal)
    throw error
  }
}

export async function probe(settings: Settings, signal: AbortSignal): Promise<string[]> {
  const response = await fetch(endpoint(settings.baseUrl, 'models'), {
    headers: headers(settings),
    signal,
  })
  if (!response.ok) throw new ModelError(await response.text(), response.status)
  const body = (await response.json()) as { data?: { id?: string }[] }
  return (body.data ?? []).map((item) => item.id ?? '').filter(Boolean)
}

export class ModelError extends Error {
  retryPlain: boolean
  status?: number
  constructor(message: string, status?: number, retryPlain = false) {
    super(message)
    this.status = status
    this.retryPlain = retryPlain
  }
}

async function chatStream(
  settings: Settings,
  messages: OaiMessage[],
  signal: AbortSignal,
  onDelta: (text: string) => void,
): Promise<AssistantDraft> {
  const response = await fetch(endpoint(settings.baseUrl, 'chat/completions'), {
    method: 'POST',
    headers: headers(settings),
    body: JSON.stringify({ model: settings.model, messages, tools: [AX_TOOL], temperature: 0.2, stream: true }),
    signal,
  })
  if (!response.ok) {
    const detail = await response.text()
    throw new ModelError(detail || `HTTP ${response.status}`, response.status, response.status === 400)
  }
  if (!response.body) throw new ModelError('empty response', response.status, true)
  const calls = new Map<number, OaiToolCall>()
  let content = ''
  await readSse(response, (data) => {
    if (data === '[DONE]') return
    const json = JSON.parse(data) as { choices?: { delta?: { content?: string; tool_calls?: ToolDelta[] } }[] }
    const delta = json.choices?.[0]?.delta
    if (delta?.content) {
      content += delta.content
      onDelta(content)
    }
    for (const tool of delta?.tool_calls ?? []) applyToolDelta(calls, tool)
  })
  return { content, toolCalls: [...calls.values()].filter((call) => call.function.name) }
}

async function chatOnce(settings: Settings, messages: OaiMessage[], signal: AbortSignal): Promise<AssistantDraft> {
  const response = await fetch(endpoint(settings.baseUrl, 'chat/completions'), {
    method: 'POST',
    headers: headers(settings),
    body: JSON.stringify({ model: settings.model, messages, tools: [AX_TOOL], temperature: 0.2, stream: false }),
    signal,
  })
  if (!response.ok) throw new ModelError(await response.text(), response.status)
  const body = (await response.json()) as {
    choices?: { message?: { content?: string | null; tool_calls?: OaiToolCall[] } }[]
  }
  const message = body.choices?.[0]?.message
  return { content: message?.content ?? '', toolCalls: message?.tool_calls ?? [] }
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
    for (const part of parts) {
      const line = part.trim()
      if (!line.startsWith('data:')) continue
      onData(line.slice(5).trim())
    }
  }
}

function headers(settings: Settings): Headers {
  const result = new Headers({ 'Content-Type': 'application/json' })
  if (settings.apiKey.trim()) result.set('Authorization', `Bearer ${settings.apiKey.trim()}`)
  return result
}

export async function rewrite(settings: Settings, file: string, selection: string, instruction: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(endpoint(settings.baseUrl, 'chat/completions'), {
    method: 'POST',
    headers: headers(settings),
    body: JSON.stringify({
      model: settings.model,
      temperature: 0,
      messages: [
        {
          role: 'system',
          content: 'Replace the selected code. Return only the replacement text. No fences. No explanation. Keep the indentation style.',
        },
        { role: 'user', content: `File: ${file}\nInstruction: ${instruction}\nSelection:\n${selection}` },
      ],
    }),
    signal,
  })
  if (!response.ok) throw new ModelError(await response.text(), response.status)
  const body = (await response.json()) as { choices?: { message?: { content?: string | null } }[] }
  return stripFence(body.choices?.[0]?.message?.content ?? '')
}

export function stripFence(text: string): string {
  const trimmed = text.trim()
  const match = /^```[a-zA-Z0-9]*\n([\s\S]*?)\n```$/.exec(trimmed)
  return match?.[1] ?? trimmed
}
