import { describe, expect, it } from 'vitest'
import { matchShortcut } from './keys'

function key(input: { key: string; ctrl?: boolean; meta?: boolean; shift?: boolean; code?: string }) {
  return matchShortcut({
    key: input.key,
    code: input.code,
    ctrlKey: input.ctrl ?? false,
    metaKey: input.meta ?? false,
    shiftKey: input.shift ?? false,
  })
}

describe('editor shortcuts', () => {
  it('saves every file on Ctrl+Shift+S and Cmd+Shift+S without closing a tab', () => {
    expect(key({ key: 's', ctrl: true, shift: true })).toEqual({ id: 'save-all', stop: true })
    expect(key({ key: 'S', ctrl: true, shift: true })).toEqual({ id: 'save-all', stop: true })
    expect(key({ key: 's', meta: true, shift: true })).toEqual({ id: 'save-all', stop: true })
  })

  it('opens find in files on Ctrl+Shift+F without taking Ctrl+P or Ctrl+F', () => {
    expect(key({ key: 'f', ctrl: true, shift: true })).toEqual({ id: 'find', stop: true })
    expect(key({ key: 'F', ctrl: true, shift: true })).toEqual({ id: 'find', stop: true })
    expect(key({ key: 'f', meta: true, shift: true })).toEqual({ id: 'find', stop: true })
    expect(key({ key: 'p', ctrl: true })).toEqual({ id: 'files', stop: true })
    expect(key({ key: 'p', ctrl: true, shift: true })).toEqual({ id: 'command-palette', stop: true })
    expect(key({ key: 'f', ctrl: true })).toBeNull()
    expect(key({ key: 'f', shift: true })).toBeNull()
  })

  it('keeps Ctrl+S on the active file and Ctrl+W on the active tab', () => {
    expect(key({ key: 's', ctrl: true })).toEqual({ id: 'save', stop: true })
    expect(key({ key: 's', meta: true })).toEqual({ id: 'save', stop: true })
    expect(key({ key: 'w', ctrl: true })).toEqual({ id: 'close-tab', stop: false })
    expect(key({ key: 'w', meta: true })).toEqual({ id: 'close-tab', stop: false })
    expect(key({ key: 's', shift: true })).toBeNull()
    expect(key({ key: 'w' })).toBeNull()
  })
})
