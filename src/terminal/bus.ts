const listeners = new Set<(text: string) => void>()
const backlog: string[] = []

export function pushTerminal(text: string) {
  backlog.push(text)
  if (backlog.length > 40) backlog.shift()
  for (const listener of listeners) listener(text)
}

export function subscribeTerminal(listener: (text: string) => void, replay = true): () => void {
  if (replay) {
    for (const text of backlog) listener(text)
  }
  listeners.add(listener)
  return () => listeners.delete(listener)
}
