import type { BufferState } from './types'

/** Stay keeps the unsaved editor text. Reload discards it and shows the disk copy. */
export type DiskChoice = 'stay' | 'reload'

/**
 * What to do with one open buffer after a read-only look at disk.
 * `ackedDisk` is a version the user already chose to keep editing over, so the same bytes do not ask again.
 */
export type DiskDecision =
  | { kind: 'same' }
  | { kind: 'reload'; text: string }
  | { kind: 'adopt'; text: string }
  | { kind: 'conflict'; text: string }
  | { kind: 'close' }
  | { kind: 'missing' }

export function reconcileBuffer(buffer: BufferState, disk: string | undefined, ackedDisk?: string): DiskDecision {
  if (disk === undefined) return buffer.content === buffer.saved ? { kind: 'close' } : { kind: 'missing' }
  if (buffer.content === disk && buffer.saved === disk) return { kind: 'same' }
  if (buffer.content === disk) return { kind: 'adopt', text: disk }
  if (buffer.content === buffer.saved) return { kind: 'reload', text: disk }
  if (disk === buffer.saved || ackedDisk === disk) return { kind: 'same' }
  return { kind: 'conflict', text: disk }
}

/** Root, every directory already listed, and every expanded directory. */
export function dirsToRefresh(entries: object, expanded: Record<string, boolean>): string[] {
  const dirs = new Set<string>([''])
  for (const dir of Object.keys(entries)) dirs.add(dir)
  for (const [dir, open] of Object.entries(expanded)) {
    if (open) dirs.add(dir)
  }
  return [...dirs].sort((a, b) => a.length - b.length || a.localeCompare(b))
}
