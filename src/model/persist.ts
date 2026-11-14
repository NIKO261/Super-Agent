import type { Persisted } from './types'

const KEY = 'super-agent.v1'

export function loadPersisted(): Persisted | null {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Persisted
    if (parsed.version !== 1) return null
    return parsed
  } catch {
    return null
  }
}

export function savePersisted(data: Persisted) {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(KEY, JSON.stringify(data))
  } catch {
    /* a full disk should not take the editor down */
  }
}
