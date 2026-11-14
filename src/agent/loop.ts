import { runAx, type AxIo, type AxRun, type EditRecord } from '../ax/run'
import { chat, type OaiMessage, type OaiToolCall, type Settings } from './openai'
import { systemPrompt } from './prompt'

export type ToolView = {
  id: string
  script: string
  output: string
  status: 'running' | 'ok' | 'error'
}

const MAX_ROUNDS = 6

export async function runTurn(options: {
  settings: Settings
  transcript: OaiMessage[]
  user: string
  signal: AbortSignal
  io: AxIo
  onUpdate: (update: { content: string; tools: ToolView[] }) => void
}): Promise<{ transcript: OaiMessage[]; content: string; tools: ToolView[]; edits: EditRecord[] }> {
  const transcript = [...options.transcript, { role: 'user' as const, content: options.user }]
  const tools: ToolView[] = []
  const edits: EditRecord[] = []
  let content = ''
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    if (options.signal.aborted) break
    const draft = await chat(
      options.settings,
      [{ role: 'system', content: systemPrompt() }, ...transcript],
      options.signal,
      (text) => {
        content = text
        options.onUpdate({ content, tools: tools.slice() })
      },
    )
    content = draft.content
    if (draft.toolCalls.length === 0) {
      transcript.push({ role: 'assistant', content })
      options.onUpdate({ content, tools: tools.slice() })
      break
    }
    transcript.push({ role: 'assistant', content: content || null, tool_calls: draft.toolCalls })
    for (const call of draft.toolCalls) {
      const view: ToolView = { id: call.id || `ax-${tools.length + 1}`, script: scriptOf(call), output: '', status: 'running' }
      tools.push(view)
      options.onUpdate({ content, tools: tools.slice() })
      const result = await runCall(call, options.io)
      view.output = result.output
      view.status = result.ok ? 'ok' : 'error'
      edits.push(...result.edits)
      transcript.push({ role: 'tool', tool_call_id: view.id, content: result.output || (result.ok ? 'ok' : '! error') })
      options.onUpdate({ content, tools: tools.slice() })
    }
  }
  return { transcript, content, tools, edits }
}

async function runCall(call: OaiToolCall, io: AxIo): Promise<AxRun> {
  if (call.function.name !== 'ax') {
    return { ok: false, output: `! unknown tool ${call.function.name}`, cwd: '', edits: [] }
  }
  try {
    return await runAx(scriptOf(call), io)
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
