import type { AxIo } from '../ax/run'
import type { MemoryWorkspace } from '../workspace/memory'

export function sse(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`
}

export function streamResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, { status, headers: { 'Content-Type': 'text/event-stream' } })
}

export function toolCallChunks(id: string, script: string): string[] {
  return [
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: 'ax', arguments: JSON.stringify({ script }) } }] } }] }),
    'data: [DONE]\n\n',
  ]
}

export function textChunks(text: string): string[] {
  return [sse({ choices: [{ delta: { content: text } }] }), 'data: [DONE]\n\n']
}

export function ioFor(workspace: MemoryWorkspace): AxIo {
  return {
    list: (dir) => workspace.list(dir),
    listAll: () => workspace.listAll(),
    read: (path) => workspace.read(path),
    write: (path, content) => workspace.write(path, content),
    remove: (path) => workspace.remove(path),
    rename: (from, to) => workspace.rename(from, to),
    mkdir: (path) => workspace.mkdir(path),
    exec: (command) => workspace.exec(command, new AbortController().signal),
  }
}
