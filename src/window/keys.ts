export type ShortcutId =
  | 'save'
  | 'save-all'
  | 'command-palette'
  | 'files'
  | 'find'
  | 'agent'
  | 'sidebar'
  | 'agent-panel'
  | 'terminal'
  | 'inline'
  | 'close-tab'
  | 'escape'

export type Shortcut = { id: ShortcutId; stop: boolean }

type KeyEvent = { key: string; code?: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }

/** Ctrl/Cmd+Shift+S saves every dirty file. Ctrl/Cmd+S and Ctrl/Cmd+W stay as they are. */
export function matchShortcut(event: KeyEvent): Shortcut | null {
  const key = event.key.toLowerCase()
  const meta = event.ctrlKey || event.metaKey
  if (!meta && event.key !== 'Escape') return null
  if (meta && key === 's' && event.shiftKey) return { id: 'save-all', stop: true }
  if (meta && key === 's') return { id: 'save', stop: true }
  if (meta && event.shiftKey && key === 'p') return { id: 'command-palette', stop: true }
  if (meta && event.shiftKey && key === 'f') return { id: 'find', stop: true }
  if (meta && key === 'p') return { id: 'files', stop: true }
  if (meta && key === 'l') return { id: 'agent', stop: false }
  if (meta && key === 'b') return { id: 'sidebar', stop: false }
  if (meta && key === '\\') return { id: 'agent-panel', stop: false }
  if (meta && (key === '`' || event.code === 'Backquote')) return { id: 'terminal', stop: false }
  if (meta && key === 'k') return { id: 'inline', stop: true }
  if (meta && key === 'w') return { id: 'close-tab', stop: false }
  if (event.key === 'Escape') return { id: 'escape', stop: false }
  return null
}
