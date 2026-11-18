export type LeaveReason = 'switch' | 'quit' | 'tab' | 'delete'
export type LeaveChoice = 'cancel' | 'discard' | 'save'

/**
 * `count` is how many paths the sheet lists.
 * Quit, switch, and delete stay the same. A single tab stays singular; several tabs say 这些文件.
 */
export function leaveCopy(reason: LeaveReason, count = 1): { title: string; body: string; confirm: string; save: string } {
  if (reason === 'quit') {
    return {
      title: '退出前还有未保存的文件',
      body: '可以保存后退出，留下继续编辑，或放弃这些修改。',
      confirm: '放弃并退出',
      save: '保存并退出',
    }
  }
  if (reason === 'tab') {
    return {
      title: count > 1 ? '这些文件还没保存' : '这个文件还没保存',
      body: '可以保存后关闭，留下继续编辑，或放弃这些修改。',
      confirm: '放弃修改',
      save: '保存并关闭',
    }
  }
  if (reason === 'delete') {
    return {
      title: '删除会丢掉未保存的修改',
      body: '删除会丢掉这些修改，而且不能撤销。可以留下继续编辑，或放弃并删除。',
      confirm: '放弃并删除',
      save: '',
    }
  }
  return {
    title: '这些文件还没保存',
    body: '可以保存后继续，留下继续编辑，或放弃修改再换项目。',
    confirm: '放弃修改',
    save: '保存后继续',
  }
}

export type LeaveAction = { choice: LeaveChoice; label: string; primary: boolean }

/**
 * Stay, discard, then save. Save is the primary action.
 * Delete has no save: writing the file and then deleting it is not a choice.
 * Stay is primary so a misclick keeps the edits.
 */
export function leaveActions(reason: LeaveReason): LeaveAction[] {
  const copy = leaveCopy(reason)
  if (reason === 'delete') {
    return [
      { choice: 'cancel', label: '留下', primary: true },
      { choice: 'discard', label: copy.confirm, primary: false },
    ]
  }
  return [
    { choice: 'cancel', label: '留下', primary: false },
    { choice: 'discard', label: copy.confirm, primary: false },
    { choice: 'save', label: copy.save, primary: true },
  ]
}

/**
 * Sidebar delete of a dirty file or folder.
 * Only an explicit discard deletes. Save, cancel, and a missing choice all stay.
 */
export function deleteGuardDecision(choice: LeaveChoice | null): 'delete' | 'stay' {
  return choice === 'discard' ? 'delete' : 'stay'
}

/**
 * A clean window closes. Dirty files ask once.
 * Discard closes. A save closes only when every write succeeded; a failed or cancelled save stays.
 * A running command is not a prompt.
 */
export function closeGuardDecision(
  dirty: readonly string[],
  choice: LeaveChoice | null,
  saved: boolean | null = null,
): 'close' | 'stay' | 'ask' {
  if (dirty.length === 0) return 'close'
  if (choice === 'discard') return 'close'
  if (choice === 'save') return saved ? 'close' : 'stay'
  if (choice === 'cancel') return 'stay'
  return 'ask'
}

type CloseEvent = { preventDefault: () => void }

/**
 * Desktop close (title-bar X, Alt+F4) otherwise drops the editor buffers.
 * preventDefault runs before the prompt, and a second request while the prompt is open does not stack another one.
 * A clean window, an explicit discard, or a successful save releases running commands and then closes.
 * Discard reverts buffers first, so the close flush cannot resurrect them.
 * Cancelling, or a save that fails, leaves those commands alone and keeps the edits.
 */
export async function installCloseGuard(options: {
  isDesktop: boolean
  dirtyPaths: () => string[]
  ask: (paths: string[]) => Promise<LeaveChoice>
  discard: () => void
  /** Persist every dirty buffer. False, a throw, or a missing callback stays and keeps the edits. */
  save?: () => Promise<boolean>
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
      if (choice === 'save') {
        let saved = false
        try {
          saved = options.save ? await options.save() : false
        } catch {
          saved = false
        }
        if (closeGuardDecision(dirty, choice, saved) !== 'close') return
        await finishClose()
        return
      }
      if (closeGuardDecision(dirty, choice) !== 'close') return
      options.discard()
      await finishClose()
    } finally {
      asking = false
    }
  })
}
