import type { EditRecord } from './run'

export type UndoIo = {
  write(path: string, content: string): Promise<void>
  remove(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
}

/**
 * Put every edit of one agent turn back, newest first. Returns the paths that could not be
 * restored, so the caller can tell the user instead of claiming a clean undo.
 */
export async function undoEdits(batch: readonly EditRecord[], io: UndoIo): Promise<string[]> {
  const failed: string[] = []
  for (const edit of [...batch].reverse()) {
    try {
      if (edit.movedFrom) await io.rename(edit.path, edit.movedFrom)
      else if (edit.created) await io.remove(edit.path)
      else await io.write(edit.path, edit.before)
    } catch {
      failed.push(edit.path)
    }
  }
  return failed
}
