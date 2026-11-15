export type PtyHandle = {
  alive: boolean
  stop: (() => void) | null
}

export function createPtyHandle(): PtyHandle {
  return { alive: true, stop: null }
}

type PtyIo = {
  start: () => Promise<void>
  listen: () => Promise<() => void>
  kill: () => Promise<void>
}

/**
 * Start a shell, then listen. If the user leaves PowerShell before either step finishes,
 * close the session that did start instead of leaving it attached to a disposed terminal.
 */
export async function openPty(handle: PtyHandle, io: PtyIo): Promise<void> {
  try {
    await io.start()
  } catch (error) {
    if (!handle.alive) return
    throw error
  }
  if (!handle.alive) {
    await io.kill()
    return
  }
  let stop: () => void
  try {
    stop = await io.listen()
  } catch (error) {
    await io.kill()
    if (!handle.alive) return
    throw error
  }
  if (!handle.alive) {
    stop()
    await io.kill()
    return
  }
  handle.stop = stop
}

export async function closePty(handle: PtyHandle, kill: () => Promise<void>): Promise<void> {
  handle.alive = false
  const stop = handle.stop
  handle.stop = null
  stop?.()
  await kill()
}
