import { isValidElement, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import type { LeaveChoice, LeaveReason } from '../window/close-guard'
import { DiskSheet, LeaveSheet } from './WorkspaceDialogs'

describe('disk conflict dialog', () => {
  it('keeps unsaved text by default and does not reuse the leave-sheet labels', () => {
    let choice: 'stay' | 'reload' | null = null
    const sheet = DiskSheet({
      paths: ['src/a.js', 'src/b.js'],
      onChoice: (value) => {
        choice = value
      },
    })
    const text = textOf(sheet)
    expect(text).toContain('磁盘上的文件已更改')
    expect(text).toContain('这些文件在编辑器外面被改过了')
    expect(text).toContain('src/a.js')
    expect(text).toContain('src/b.js')
    expect(text).not.toContain('留下')
    expect(text).not.toContain('放弃')
    expect(text).not.toContain('保存并')
    expect(text).not.toContain('保存后')
    expect(text).not.toContain('删除')
    const actions = buttons(sheet)
    expect(actions.map((button) => button.label)).toEqual(['保留', '重新加载'])
    actions[0]?.onClick()
    expect(choice).toBe('stay')
    actions[1]?.onClick()
    expect(choice).toBe('reload')
    const one = textOf(DiskSheet({ paths: ['a.js'], onChoice: () => undefined }))
    expect(one).toContain('这个文件在编辑器外面被改过了')
    expect(one).not.toContain('这些文件在编辑器外面被改过了')
  })
})

describe('leave dialog', () => {
  it('exposes save for quitting and for switching projects', () => {
    expect(labels('quit')).toEqual(['留下', '放弃并退出', '保存并退出'])
    expect(labels('switch')).toEqual(['留下', '放弃修改', '保存后继续'])
    expect(labels('tab')).toEqual(['留下', '放弃修改', '保存并关闭'])
    expect(labels('delete')).toEqual(['留下', '放弃并删除'])
    let choice: LeaveChoice | null = null
    const save = buttons(LeaveSheet({ paths: ['src/a.js'], reason: 'quit', onLeave: (value) => {
      choice = value
    } })).find((button) => button.label === '保存并退出')
    save?.onClick()
    expect(choice).toBe('save')
  })

  it('lists the dirty paths and says delete cannot be undone', () => {
    let choice: LeaveChoice | null = null
    const sheet = LeaveSheet({
      paths: ['src/a.js', 'src/nested/b.js'],
      reason: 'delete',
      onLeave: (value) => {
        choice = value
      },
    })
    const text = textOf(sheet)
    expect(text).toContain('删除会丢掉未保存的修改')
    expect(text).toContain('不能撤销')
    expect(text).toContain('src/a.js')
    expect(text).toContain('src/nested/b.js')
    expect(text).not.toContain('保存并')
    expect(buttons(sheet).some((button) => button.label.includes('保存'))).toBe(false)
    buttons(sheet).find((button) => button.label === '放弃并删除')?.onClick()
    expect(choice).toBe('discard')
    buttons(sheet).find((button) => button.label === '留下')?.onClick()
    expect(choice).toBe('cancel')
  })

  it('says 这些文件 only when a tab sheet lists more than one path', () => {
    const one = textOf(LeaveSheet({ paths: ['a.js'], reason: 'tab', onLeave: () => undefined }))
    const many = textOf(LeaveSheet({ paths: ['a.js', 'b.js'], reason: 'tab', onLeave: () => undefined }))
    expect(one).toContain('这个文件还没保存')
    expect(one).not.toContain('这些文件')
    expect(many).toContain('这些文件还没保存')
    expect(many).toContain('a.js')
    expect(many).toContain('b.js')
    expect(buttons(LeaveSheet({ paths: ['a.js', 'b.js'], reason: 'tab', onLeave: () => undefined })).map((button) => button.label)).toEqual(['留下', '放弃修改', '保存并关闭'])
    const quitting = textOf(LeaveSheet({ paths: ['a.js', 'b.js'], reason: 'quit', onLeave: () => undefined }))
    expect(quitting).toContain('退出前还有未保存的文件')
    expect(quitting).not.toContain('这些文件还没保存')
    const switching = textOf(LeaveSheet({ paths: ['a.js', 'b.js'], reason: 'switch', onLeave: () => undefined }))
    expect(switching).toContain('这些文件还没保存')
    expect(switching).toContain('换项目')
  })
})

function labels(reason: LeaveReason): string[] {
  return buttons(LeaveSheet({ paths: ['src/a.js'], reason, onLeave: () => undefined })).map((button) => button.label)
}

function textOf(node: ReactNode): string {
  const parts: string[] = []
  const visit = (child: ReactNode) => {
    if (child == null || typeof child === 'boolean') return
    if (typeof child === 'string' || typeof child === 'number') {
      parts.push(String(child))
      return
    }
    if (Array.isArray(child)) {
      child.forEach(visit)
      return
    }
    if (!isValidElement(child)) return
    visit((child.props as { children?: ReactNode }).children)
  }
  visit(node)
  return parts.join('\n')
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
