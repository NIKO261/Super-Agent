import { describe, expect, it } from 'vitest'
import { closePty, createPtyHandle, openPty } from './pty-session'

describe('PowerShell session', () => {
  it('kills a shell that finishes starting after the user already left', async () => {
    let release: () => void = () => undefined
    const started = new Promise<void>((resolve) => {
      release = resolve
    })
    const events: string[] = []
    const handle = createPtyHandle()
    const opening = openPty(handle, {
      start: () => started.then(() => {
        events.push('start')
      }),
      listen: async () => {
        events.push('listen')
        return () => events.push('stop')
      },
      kill: async () => {
        events.push('kill')
      },
    })
    await closePty(handle, async () => {
      events.push('close-kill')
    })
    release()
    await opening
    expect(events).toEqual(['close-kill', 'start', 'kill'])
  })

  it('stops the listener when the session was already open', async () => {
    const events: string[] = []
    const handle = createPtyHandle()
    await openPty(handle, {
      start: async () => undefined,
      listen: async () => () => events.push('stop'),
      kill: async () => events.push('kill'),
    })
    await closePty(handle, async () => {
      events.push('close-kill')
    })
    expect(events).toEqual(['stop', 'close-kill'])
  })
})
