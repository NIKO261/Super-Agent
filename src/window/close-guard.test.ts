import { describe, expect, it } from 'vitest'
import { closeGuardDecision, deleteGuardDecision, installCloseGuard, leaveActions, leaveCopy } from './close-guard'

describe('leave copy', () => {
  it('uses different words for quitting and for switching projects', () => {
    expect(leaveCopy('quit').confirm).toBe('放弃并退出')
    expect(leaveCopy('quit').save).toBe('保存并退出')
    expect(leaveCopy('quit').title).toContain('退出')
    expect(leaveCopy('switch').confirm).toBe('放弃修改')
    expect(leaveCopy('switch').save).toBe('保存后继续')
  })

  it('puts save last as the primary action', () => {
    const quit = leaveActions('quit')
    const switching = leaveActions('switch')
    const tab = leaveActions('tab')
    expect(quit.map((action) => action.label)).toEqual(['留下', '放弃并退出', '保存并退出'])
    expect(quit.map((action) => action.choice)).toEqual(['cancel', 'discard', 'save'])
    expect(quit.find((action) => action.primary)?.choice).toBe('save')
    expect(switching.map((action) => action.label)).toEqual(['留下', '放弃修改', '保存后继续'])
    expect(switching.find((action) => action.choice === 'save')?.primary).toBe(true)
    expect(tab.map((action) => action.label)).toEqual(['留下', '放弃修改', '保存并关闭'])
    expect(tab.map((action) => action.choice)).toEqual(['cancel', 'discard', 'save'])
    expect(tab.find((action) => action.primary)?.choice).toBe('save')
  })

  it('does not offer save when deleting, and only an explicit discard deletes', () => {
    const copy = leaveCopy('delete')
    expect(copy.title).toContain('删除')
    expect(copy.title).toContain('未保存')
    expect(copy.body).toContain('丢掉')
    expect(copy.body).toContain('不能撤销')
    expect(copy.body).toContain('留下')
    expect(copy.confirm).toBe('放弃并删除')
    expect(copy.title).not.toContain('退出')
    expect(copy.body).not.toContain('保存')
    const actions = leaveActions('delete')
    expect(actions.map((action) => action.label)).toEqual(['留下', '放弃并删除'])
    expect(actions.map((action) => action.choice)).toEqual(['cancel', 'discard'])
    expect(actions.some((action) => action.choice === 'save')).toBe(false)
    expect(actions.find((action) => action.primary)?.choice).toBe('cancel')
    expect(deleteGuardDecision('discard')).toBe('delete')
    expect(deleteGuardDecision('cancel')).toBe('stay')
    expect(deleteGuardDecision('save')).toBe('stay')
    expect(deleteGuardDecision(null)).toBe('stay')
  })

  it('talks about closing this file, not quitting or switching projects', () => {
    const copy = leaveCopy('tab')
    expect(copy.title).toBe('这个文件还没保存')
    expect(copy.body).toContain('保存后关闭')
    expect(copy.body).toContain('留下继续编辑')
    expect(copy.body).toContain('放弃')
    expect(copy.title).not.toContain('退出')
    expect(copy.body).not.toContain('退出')
    expect(copy.body).not.toContain('换项目')
    expect(copy.confirm).toBe('放弃修改')
    expect(copy.save).toBe('保存并关闭')
    expect(leaveCopy('tab', 1).title).toBe('这个文件还没保存')
  })

  it('talks about these files when several tabs are closing, and leaves the other reasons alone', () => {
    const many = leaveCopy('tab', 2)
    expect(many.title).toBe('这些文件还没保存')
    expect(many.body).toContain('保存后关闭')
    expect(many.body).toContain('留下继续编辑')
    expect(many.body).toContain('放弃')
    expect(many.title).not.toContain('退出')
    expect(many.body).not.toContain('退出')
    expect(many.body).not.toContain('换项目')
    expect(many.confirm).toBe('放弃修改')
    expect(many.save).toBe('保存并关闭')
    expect(leaveActions('tab').map((action) => action.label)).toEqual(['留下', '放弃修改', '保存并关闭'])
    expect(leaveActions('tab').find((action) => action.primary)?.choice).toBe('save')
    expect(leaveCopy('quit', 4)).toEqual(leaveCopy('quit'))
    expect(leaveCopy('switch', 4)).toEqual(leaveCopy('switch'))
    expect(leaveCopy('delete', 4)).toEqual(leaveCopy('delete'))
    expect(leaveActions('quit').map((action) => action.label)).toEqual(['留下', '放弃并退出', '保存并退出'])
    expect(leaveActions('switch').map((action) => action.label)).toEqual(['留下', '放弃修改', '保存后继续'])
    expect(leaveActions('delete').map((action) => action.label)).toEqual(['留下', '放弃并删除'])
  })
})

describe('close guard', () => {
  it('closes immediately when nothing is dirty', () => {
    expect(closeGuardDecision([], null)).toBe('close')
  })

  it('stays open until the user discards', () => {
    expect(closeGuardDecision(['a.js'], null)).toBe('ask')
    expect(closeGuardDecision(['a.js'], 'cancel')).toBe('stay')
    expect(closeGuardDecision(['a.js'], 'discard')).toBe('close')
  })

  it('closes after a successful save and stays when the save fails or is cancelled', () => {
    expect(closeGuardDecision(['a.js'], 'save', true)).toBe('close')
    expect(closeGuardDecision(['a.js'], 'save', false)).toBe('stay')
    expect(closeGuardDecision(['a.js'], 'save', null)).toBe('stay')
    expect(closeGuardDecision(['a.js'], 'save')).toBe('stay')
  })

  it('does not install a listener outside the desktop app', async () => {
    let listened = false
    await installCloseGuard({
      isDesktop: false,
      dirtyPaths: () => ['a.js'],
      ask: async () => 'discard',
      discard: () => undefined,
      close: async () => undefined,
      listen: async () => {
        listened = true
        return () => undefined
      },
    })
    expect(listened).toBe(false)
  })

  it('asks once, drops the edits, then lets the window close', async () => {
    let handler: (event: { preventDefault: () => void }) => void | Promise<void> = () => undefined
    const prevented: number[] = []
    let discarded = 0
    let released = 0
    let closes = 0
    let release: (choice: 'cancel' | 'discard') => void = () => undefined
    await installCloseGuard({
      isDesktop: true,
      dirtyPaths: () => ['src/a.js'],
      ask: () => new Promise((resolve) => {
        release = resolve
      }),
      discard: () => {
        discarded += 1
      },
      shutdown: async () => {
        released += 1
      },
      close: async () => {
        closes += 1
        await handler({ preventDefault: () => prevented.push(3) })
      },
      listen: async (fn) => {
        handler = fn
        return () => undefined
      },
    })
    const first = handler({ preventDefault: () => prevented.push(1) })
    const second = handler({ preventDefault: () => prevented.push(2) })
    expect(prevented).toEqual([1, 2])
    release('discard')
    await first
    await second
    expect(discarded).toBe(1)
    expect(released).toBe(1)
    expect(closes).toBe(1)
    expect(prevented).toEqual([1, 2])
  })

  it('keeps the window open when the user stays', async () => {
    let handler: (event: { preventDefault: () => void }) => void | Promise<void> = () => undefined
    let closed = false
    let released = false
    await installCloseGuard({
      isDesktop: true,
      dirtyPaths: () => ['a.js'],
      ask: async () => 'cancel',
      discard: () => undefined,
      shutdown: async () => {
        released = true
      },
      close: async () => {
        closed = true
      },
      listen: async (fn) => {
        handler = fn
        return () => undefined
      },
    })
    let prevented = false
    await handler({ preventDefault: () => {
      prevented = true
    } })
    expect(prevented).toBe(true)
    expect(closed).toBe(false)
    expect(released).toBe(false)
  })

  it('saves and then closes without discarding the edits', async () => {
    let handler: (event: { preventDefault: () => void }) => void | Promise<void> = () => undefined
    const order: string[] = []
    await installCloseGuard({
      isDesktop: true,
      dirtyPaths: () => ['src/a.js'],
      ask: async () => 'save',
      discard: () => order.push('discard'),
      save: async () => {
        order.push('save')
        return true
      },
      shutdown: async () => {
        order.push('shutdown')
      },
      close: async () => {
        order.push('close')
        await handler({ preventDefault: () => order.push('reenter') })
      },
      listen: async (fn) => {
        handler = fn
        return () => undefined
      },
    })
    await handler({ preventDefault: () => order.push('prevent') })
    expect(order).toEqual(['prevent', 'save', 'shutdown', 'close'])
  })

  it('stays open when the save fails', async () => {
    let handler: (event: { preventDefault: () => void }) => void | Promise<void> = () => undefined
    let discarded = false
    let released = false
    let closed = false
    await installCloseGuard({
      isDesktop: true,
      dirtyPaths: () => ['a.js'],
      ask: async () => 'save',
      discard: () => {
        discarded = true
      },
      save: async () => false,
      shutdown: async () => {
        released = true
      },
      close: async () => {
        closed = true
      },
      listen: async (fn) => {
        handler = fn
        return () => undefined
      },
    })
    let prevented = false
    await handler({ preventDefault: () => {
      prevented = true
    } })
    expect(prevented).toBe(true)
    expect(discarded).toBe(false)
    expect(released).toBe(false)
    expect(closed).toBe(false)
  })

  it('stays open when saving throws', async () => {
    let handler: (event: { preventDefault: () => void }) => void | Promise<void> = () => undefined
    let closed = false
    await installCloseGuard({
      isDesktop: true,
      dirtyPaths: () => ['a.js'],
      ask: async () => 'save',
      discard: () => undefined,
      save: async () => {
        throw new Error('disk full')
      },
      close: async () => {
        closed = true
      },
      listen: async (fn) => {
        handler = fn
        return () => undefined
      },
    })
    await handler({ preventDefault: () => undefined })
    expect(closed).toBe(false)
  })

  it('kills exec and the pty when a clean window closes', async () => {
    let handler: (event: { preventDefault: () => void }) => void | Promise<void> = () => undefined
    const order: string[] = []
    await installCloseGuard({
      isDesktop: true,
      dirtyPaths: () => [],
      ask: async () => {
        throw new Error('should not ask')
      },
      discard: () => order.push('discard'),
      shutdown: async () => {
        order.push('exec')
        order.push('pty')
      },
      close: async () => {
        order.push('close')
        await handler({ preventDefault: () => order.push('reenter') })
      },
      listen: async (fn) => {
        handler = fn
        return () => undefined
      },
    })
    await handler({ preventDefault: () => order.push('prevent') })
    expect(order).toEqual(['prevent', 'exec', 'pty', 'close'])
  })
})
