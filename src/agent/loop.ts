import { runAx, type AxIo, type AxRun, type EditRecord } from '../ax/run'
import { supportsVision } from './catalog'
import { userContentParts } from './images'
import { chat, type OaiMessage, type OaiToolCall, type Settings } from './openai'
import { systemPrompt, wantsFrontend, type PromptMode } from './prompt'
import { estimateText, fitMessages, promptBudget, type TokenUsage } from './usage'

export type ToolView = {
  id: string
  script: string
  output: string
  status: 'running' | 'ok' | 'error'
  /** What this script changed. Kept in memory for diff and undo; dropped before persisting. */
  edits?: EditRecord[]
}

export const MAX_ROUNDS = 12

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
  /** Set when the turn ended early. Edits already written are still listed above so they can be undone. */
  error?: unknown
  stopped?: 'aborted' | 'rounds'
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
}): Promise<TurnResult> {
  const mode = options.mode ?? (wantsFrontend(options.user) ? 'frontend' : 'default')
  const images = supportsVision(options.settings.model) ? (options.images ?? []) : []
  const transcript = [...options.transcript, { role: 'user' as const, content: userContentParts(options.user, images) }]
  const tools: ToolView[] = []
  const edits: EditRecord[] = []
  let content = ''
  let finished = false
  const result = (extra: Partial<TurnResult> = {}): TurnResult => ({ transcript, content, tools, edits, ...extra })
  try {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      if (options.signal.aborted) return result({ stopped: 'aborted' })
      const started = performance.now()
      const payload = fitMessages(
        [{ role: 'system' as const, content: systemPrompt(mode) }, ...transcript],
        promptBudget(options.settings.contextWindow ?? 32_768),
      )
      const draft = await chat(options.settings, payload, options.signal, (text) => {
        content = text
        const seconds = (performance.now() - started) / 1000
        const liveRate = seconds > 0.2 ? estimateText(text) / seconds : 0
        options.onUpdate({ content, tools: tools.slice(), liveRate })
      })
      content = draft.content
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
    // Out of rounds while the model still wanted tools. Say so, so the user can say "continue".
    const note = `已连续调用 ${MAX_ROUNDS} 轮工具后暂停。已完成的修改都保留着；回复“继续”可以接着做。`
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
