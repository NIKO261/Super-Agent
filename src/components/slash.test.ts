import { describe, expect, it } from 'vitest'
import { wantsFrontend } from '../agent/prompt'
import {
  acceptSlash,
  applyCommand,
  composeAction,
  filterSlash,
  findSlash,
  resolveSubmit,
  slashQuery,
  SLASH_COMMANDS,
  visibleSlash,
} from './slash'

const fix = findSlash('fix')!
const explain = findSlash('解释')!
const ui = findSlash('ui')!
const newer = findSlash('new')!

describe('slash query', () => {
  it('reads a command at the start or after whitespace', () => {
    expect(slashQuery('/', 1)).toBe('')
    expect(slashQuery('/fix', 4)).toBe('fix')
    expect(slashQuery('先看 /re', '先看 /re'.length)).toBe('re')
    expect(slashQuery('/解释', 3)).toBe('解释')
  })

  it('ignores slashes that are not a command token', () => {
    expect(slashQuery('foo/bar', 7)).toBeNull()
    expect(slashQuery('see http://x', 12)).toBeNull()
    expect(slashQuery('//', 2)).toBeNull()
    expect(slashQuery('/fix ', 5)).toBeNull()
    expect(slashQuery('@src/duration.js', 16)).toBeNull()
    expect(slashQuery('/fix more', 4)).toBe('fix')
    expect(slashQuery('/fix more', '/fix more'.length)).toBeNull()
  })
})

describe('slash filter', () => {
  it('lists every command in catalog order when the query is empty', () => {
    expect(filterSlash('').map((command) => command.id)).toEqual(SLASH_COMMANDS.map((command) => command.id))
    expect(filterSlash('').map((command) => command.name)).toEqual(['解释', '修复', '审查', '测试', '只读', '界面', '重构', '新对话', '帮助'])
  })

  it('ranks an exact token ahead of a prefix', () => {
    expect(filterSlash('fix').map((command) => command.id)).toEqual(['fix'])
    expect(filterSlash('解释').map((command) => command.id)).toEqual(['explain'])
    expect(filterSlash('ui').map((command) => command.id)).toEqual(['ui'])
    expect(filterSlash('repair')[0]?.id).toBe('fix')
    expect(filterSlash('frontend')[0]?.id).toBe('ui')
  })

  it('keeps a short prefix useful and drops unknown text', () => {
    expect(filterSlash('f').map((command) => command.id)).toEqual(['fix'])
    expect(filterSlash('ref').map((command) => command.id)).toEqual(['refactor'])
    expect(filterSlash('re').map((command) => command.id)).toEqual(['review', 'refactor'])
    expect(filterSlash('rep').map((command) => command.id)).toEqual(['fix'])
    expect(filterSlash('fro').map((command) => command.id)).toEqual(['ui'])
    expect(filterSlash('ft')).toEqual([])
    expect(filterSlash('修').map((command) => command.id)[0]).toBe('fix')
    expect(filterSlash('nope')).toEqual([])
  })

  it('stays closed after Escape and when nothing matches', () => {
    expect(visibleSlash('fix', null).map((command) => command.id)).toEqual(['fix'])
    expect(visibleSlash('fix', 'fix')).toEqual([])
    expect(visibleSlash('', '')).toEqual([])
    expect(visibleSlash('nope', null)).toEqual([])
    expect(visibleSlash(null, null)).toEqual([])
  })
})

describe('slash expansion', () => {
  it('replaces a prompt command with an editable instruction', () => {
    const applied = acceptSlash('/fix', 4, fix)
    expect(applied).toEqual({ type: 'prompt', text: `${fix.instruction} `, caret: fix.instruction.length + 1 })
    expect(applied?.text.startsWith('/')).toBe(false)
  })

  it('keeps text around the token and drops a dangling local command', () => {
    expect(acceptSlash('看看 /exp', '看看 /exp'.length, explain)?.text).toBe(`看看 ${explain.instruction} `)
    expect(acceptSlash('先 /new', 6, newer)).toEqual({ type: 'new', text: '先', caret: 1 })
    expect(acceptSlash('/ui', 3, ui)).toEqual({ type: 'ui', text: '', caret: 0 })
    const partial = acceptSlash('/fix', 3, fix)
    expect(partial?.text.endsWith('x')).toBe(true)
    expect(partial?.text.startsWith(fix.instruction)).toBe(true)
  })

  it('inserts from the help list when the token is already gone', () => {
    const applied = applyCommand('补充：', 3, explain)
    expect(applied.text).toBe(`补充：${explain.instruction} `)
    expect(applied.caret).toBe(applied.text.length)
  })

  it('does not use words that would turn on the interface prompt by themselves', () => {
    for (const command of SLASH_COMMANDS) {
      if (!command.instruction) continue
      expect(wantsFrontend(command.instruction)).toBe(false)
    }
  })
})

describe('resolveSubmit', () => {
  it('expands a known command and keeps the extra words', () => {
    const plan = resolveSubmit('/fix 空指针')
    expect(plan).toEqual({ type: 'send', text: `${fix.instruction} 空指针`, readonly: false })
    expect(resolveSubmit('/解释')).toMatchObject({ type: 'send', readonly: true })
    expect(resolveSubmit('/review 看看竞态')).toMatchObject({ type: 'send', readonly: true })
    expect(resolveSubmit('/ask 为什么是空的')).toMatchObject({ type: 'send', text: expect.stringContaining('为什么是空的') as string })
    expect(resolveSubmit('/重构')).toMatchObject({ text: expect.stringContaining('保持对外行为不变') as string })
    expect(resolveSubmit('/测试')).toMatchObject({ text: expect.stringContaining('不要删掉或削弱已有测试') as string })
    expect(resolveSubmit('/FIX')).toMatchObject({ type: 'send', text: fix.instruction, readonly: false })
  })

  it('sends unknown text unchanged, including a help sentence', () => {
    expect(resolveSubmit('/foo')).toEqual({ type: 'send', text: '/foo', readonly: false })
    expect(resolveSubmit('/f')).toEqual({ type: 'send', text: '/f', readonly: false })
    expect(resolveSubmit('/help me')).toEqual({ type: 'send', text: '/help me', readonly: false })
    expect(resolveSubmit('请看 /fix')).toEqual({ type: 'send', text: '请看 /fix', readonly: false })
    expect(resolveSubmit('普通的一句')).toEqual({ type: 'send', text: '普通的一句', readonly: false })
  })

  it('runs help, new chat, and the interface switch locally', () => {
    expect(resolveSubmit('/help')).toEqual({ type: 'help' })
    expect(resolveSubmit('/帮助')).toEqual({ type: 'help' })
    expect(resolveSubmit('/?')).toEqual({ type: 'help' })
    expect(resolveSubmit('/new')).toEqual({ type: 'new', rest: '' })
    expect(resolveSubmit('/新对话 继续看测试')).toEqual({ type: 'new', rest: '继续看测试' })
    expect(resolveSubmit('/ui')).toEqual({ type: 'ui', rest: '' })
    expect(resolveSubmit('/界面 调整间距')).toEqual({ type: 'ui', rest: '调整间距' })
    expect(resolveSubmit('/fix\n再看边界')).toMatchObject({ text: expect.stringContaining('再看边界') as string })
  })

  it('keeps the read-only flag after the command has been expanded', () => {
    const expanded = acceptSlash('/解释', 3, explain)!
    expect(resolveSubmit(expanded.text)).toEqual({ type: 'send', text: expanded.text, readonly: true })
    expect(resolveSubmit(`${fix.instruction} 空指针`).readonly).toBe(false)
  })
})

describe('compose keys', () => {
  it('moves, accepts, and dismisses the slash menu like the @ menu', () => {
    expect(composeAction({ key: 'ArrowDown' }, 'slash')).toEqual({ type: 'move', menu: 'slash', dir: 1 })
    expect(composeAction({ key: 'ArrowUp' }, 'slash')).toEqual({ type: 'move', menu: 'slash', dir: -1 })
    expect(composeAction({ key: 'Enter' }, 'slash')).toEqual({ type: 'accept', menu: 'slash' })
    expect(composeAction({ key: 'Tab' }, 'slash')).toEqual({ type: 'accept', menu: 'slash' })
    expect(composeAction({ key: 'Escape' }, 'slash')).toEqual({ type: 'dismiss', menu: 'slash' })
    expect(composeAction({ key: 'Enter' }, 'mention')).toEqual({ type: 'accept', menu: 'mention' })
    expect(composeAction({ key: 'Tab' }, 'mention')).toEqual({ type: 'accept', menu: 'mention' })
    expect(composeAction({ key: 'Escape' }, 'mention')).toEqual({ type: 'dismiss', menu: 'mention' })
    expect(composeAction({ key: 'ArrowDown' }, 'help')).toEqual({ type: 'move', menu: 'help', dir: 1 })
    expect(composeAction({ key: 'Enter' }, 'help')).toEqual({ type: 'accept', menu: 'help' })
    expect(composeAction({ key: 'Escape' }, 'help')).toEqual({ type: 'dismiss', menu: 'help' })
  })

  it('still sends on Ctrl/Cmd+Enter and does not trap a closed menu', () => {
    expect(composeAction({ key: 'Enter', ctrlKey: true }, 'slash')).toEqual({ type: 'send' })
    expect(composeAction({ key: 'Enter', metaKey: true }, 'mention')).toEqual({ type: 'send' })
    expect(composeAction({ key: 'Enter', ctrlKey: true }, null)).toEqual({ type: 'send' })
    expect(composeAction({ key: 'Enter', shiftKey: true }, 'slash')).toEqual({ type: 'noop' })
    expect(composeAction({ key: 'ArrowDown' }, null)).toEqual({ type: 'noop' })
    expect(composeAction({ key: 'Enter' }, null)).toEqual({ type: 'noop' })
    expect(composeAction({ key: 'Tab' }, null)).toEqual({ type: 'noop' })
    expect(composeAction({ key: 'Enter', isComposing: true }, 'slash')).toEqual({ type: 'noop' })
  })
})
