import { describe, expect, it } from 'vitest'
import { MemoryWorkspace } from './memory'
import { cancellableExec, releaseDesktopProcesses } from './desktop'

describe('desktop exec abort', () => {
  it('does not start a command when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    let started = false
    const result = await cancellableExec('echo hi', controller.signal, {
      run: async () => {
        started = true
        return { code: 0, output: 'hi' }
      },
      cancel: async () => undefined,
    })
    expect(started).toBe(false)
    expect(result).toEqual({ code: 1, output: 'aborted' })
  })

  it('returns the command result when it is not aborted', async () => {
    const result = await cancellableExec('echo hi', new AbortController().signal, {
      run: async (_id, command) => ({ code: 0, output: command }),
      cancel: async () => {
        throw new Error('cancel')
      },
    })
    expect(result).toEqual({ code: 0, output: 'echo hi' })
  })

  it('rethrows a safety-cap timeout instead of inventing an exit code', async () => {
    const signal = new AbortController().signal
    await expect(cancellableExec('npm test', signal, {
      run: async () => {
        throw 'timeout'
      },
      cancel: async () => undefined,
    })).rejects.toBe('timeout')
    await expect(cancellableExec('npm test', signal, {
      run: async () => {
        throw new Error('timeout\npartial')
      },
      cancel: async () => undefined,
    })).rejects.toThrow('timeout\npartial')
  })

  it('keeps an abort when it races a timeout rejection', async () => {
    const controller = new AbortController()
    const result = await cancellableExec('npm test', controller.signal, {
      run: () => new Promise((_resolve, reject) => {
        controller.abort()
        reject('timeout\npartial')
      }),
      cancel: async () => undefined,
    })
    expect(result).toEqual({ code: 1, output: 'aborted' })
  })

  it('cancels the in-flight command when the signal aborts', async () => {
    const controller = new AbortController()
    let runId = ''
    const cancelled: string[] = []
    const result = await cancellableExec('sleep 30', controller.signal, {
      run: (id) =>
        new Promise((_resolve, reject) => {
          runId = id
          controller.abort()
          reject(new Error('still running'))
        }),
      cancel: async (id) => {
        cancelled.push(id)
      },
    })
    expect(runId).not.toBe('')
    expect(cancelled).toEqual([runId])
    expect(result).toEqual({ code: 1, output: 'aborted' })
  })
})

describe('browser exec', () => {
  it('stays unavailable, and an aborted signal does not invent a shell', async () => {
    const workspace = new MemoryWorkspace({})
    const open = await workspace.exec('Get-Process', new AbortController().signal)
    expect(open).toEqual({ code: 127, output: 'ps needs the Windows app' })
    const controller = new AbortController()
    controller.abort()
    expect(await workspace.exec('Get-Process', controller.signal)).toEqual({ code: 1, output: 'aborted' })
  })
})

describe('release on close', () => {
  it('stops the agent, cancels exec, and kills the pty', async () => {
    const order: string[] = []
    await releaseDesktopProcesses({
      stop: () => order.push('stop'),
      cancelExec: async () => {
        order.push('exec')
      },
      killPty: async () => {
        order.push('pty')
      },
    })
    expect(order[0]).toBe('stop')
    expect(order.slice(1).sort()).toEqual(['exec', 'pty'])
  })

  it('still kills processes when stop throws', async () => {
    let exec = false
    let pty = false
    await expect(
      releaseDesktopProcesses({
        stop: () => {
          throw new Error('stop')
        },
        cancelExec: async () => {
          exec = true
        },
        killPty: async () => {
          pty = true
        },
      }),
    ).rejects.toThrow('stop')
    expect(exec).toBe(true)
    expect(pty).toBe(true)
  })

  it('kills the pty even if cancelling exec fails', async () => {
    let pty = false
    await releaseDesktopProcesses({
      stop: () => undefined,
      cancelExec: async () => {
        throw new Error('invoke')
      },
      killPty: async () => {
        pty = true
      },
    })
    expect(pty).toBe(true)
  })
})
