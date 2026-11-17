import { isValidElement, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import type { LeaveChoice, LeaveReason } from '../window/close-guard'
import { LeaveSheet } from './WorkspaceDialogs'

describe('leave dialog', () => {
  it('exposes save for quitting and for switching projects', () => {
    expect(labels('quit')).toEqual(['留下', '放弃并退出', '保存并退出'])
    expect(labels('switch')).toEqual(['留下', '放弃修改', '保存后继续'])
    expect(labels('tab')).toEqual(['留下', '放弃修改', '保存并关闭'])
    let choice: LeaveChoice | null = null
    const save = buttons(LeaveSheet({ paths: ['src/a.js'], reason: 'quit', onLeave: (value) => {
      choice = value
    } })).find((button) => button.label === '保存并退出')
    save?.onClick()
    expect(choice).toBe('save')
  })
})

function labels(reason: LeaveReason): string[] {
  return buttons(LeaveSheet({ paths: ['src/a.js'], reason, onLeave: () => undefined })).map((button) => button.label)
}

function buttons(node: ReactNode): { label: string; onClick: () => void }[] {
  const found: { label: string; onClick: () => void }[] = []
  const visit = (child: ReactNode) => {
    if (Array.isArray(child)) {
      child.forEach(visit)
      return
    }
    if (!isValidElement(child)) return
    const props = child.props as { children?: ReactNode; onClick?: () => void }
    if (typeof props.onClick === 'function' && (typeof props.children === 'string' || typeof props.children === 'number')) {
      found.push({ label: String(props.children), onClick: props.onClick })
    }
    visit(props.children)
  }
  visit(node)
  return found
}
