import { useIde } from '../model/store'
import { currentWorkspace } from '../workspace/active'
import { isDesktop } from '../workspace/desktop'
import { copyToClipboard, performLocate, type LocateActionId, type LocateOutcome } from '../workspace/locate'

/** Status-bar entry for the sidebar, tab menu, and command palette. Does not touch editor buffers. */
export async function locatePath(
  action: LocateActionId,
  path: string | null,
  writeText?: (text: string) => Promise<void>,
): Promise<LocateOutcome> {
  const workspace = currentWorkspace()
  const outcome = await performLocate(action, path, {
    desktop: isDesktop(),
    locate: (target) => workspace.locate(target),
    reveal: (target) => workspace.reveal(target),
    writeText: writeText ?? copyToClipboard,
  })
  useIde.getState().setStatus(outcome.status)
  return outcome
}
