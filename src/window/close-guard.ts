export type LeaveReason = 'switch' | 'quit'
export type LeaveChoice = 'cancel' | 'discard'

export function leaveCopy(reason: LeaveReason): { title: string; body: string; confirm: string } {
  if (reason === 'quit') {
    return {
      title: '退出前还有未保存的文件',
      body: '退出会丢掉下面的修改。可以留下继续编辑。',
      confirm: '放弃并退出',
    }
  }
  return {
    title: '这些文件还没保存',
    body: '换项目会丢掉下面的修改。可以留下继续编辑，或放弃修改再继续。',
    confirm: '放弃修改',
  }
}

/** A clean window closes. Dirty files ask once; only an explicit discard closes. A running command is not a prompt. */
export function closeGuardDecision(dirty: readonly string[], choice: LeaveChoice | null): 'close' | 'stay' | 'ask' {
  if (dirty.length === 0) return 'close'
  if (choice === 'discard') return 'close'
  if (choice === 'cancel') return 'stay'
  return 'ask'
}

type CloseEvent = { preventDefault: () => void }

/**
 * Desktop close (title-bar X, Alt+F4) otherwise drops the editor buffers.
 * preventDefault runs before the prompt, and a second request while the prompt is open does not stack another one.
 * A clean window, or an explicit discard, releases running commands and then closes.
 * Cancelling the prompt leaves those commands alone.
 */
export async function installCloseGuard(options: {
  isDesktop: boolean
  dirtyPaths: () => string[]
  ask: (paths: string[]) => Promise<LeaveChoice>
  discard: () => void
  /** Runs only when the window is actually going to close. */
  shutdown?: () => Promise<void> | void
  close: () => Promise<void>
  listen: (handler: (event: CloseEvent) => void | Promise<void>) => Promise<() => void>
}): Promise<() => void> {
  if (!options.isDesktop) return () => undefined
  let allow = false
  let asking = false
  let closing = false
  async function finishClose() {
    if (closing) return
    closing = true
    try {
      await options.shutdown?.()
    } catch {
      // A failed kill must not trap the window open.
    }
    allow = true
    try {
      await options.close()
    } catch (error) {
      allow = false
      closing = false
      throw error
    }
  }
  return options.listen(async (event) => {
    if (allow) return
    const dirty = options.dirtyPaths()
    if (closeGuardDecision(dirty, null) === 'close') {
      event.preventDefault()
      await finishClose()
      return
    }
    event.preventDefault()
    if (asking) return
    asking = true
    try {
      const choice = await options.ask(dirty)
      if (closeGuardDecision(dirty, choice) !== 'close') return
      options.discard()
      await finishClose()
    } finally {
      asking = false
    }
  })
}
