import { describe, expect, it } from 'vitest'
import { paletteEntries, tabMenuItems } from './editor-commands'

describe('tab close commands', () => {
  it('shows the tab menu and the matching palette commands', () => {
    expect(tabMenuItems.map((item) => item.label)).toEqual(['关闭', '关闭其他', '关闭已保存的', '关闭全部'])
    expect(paletteEntries.find((entry) => entry.id === 'find')).toEqual({ id: 'find', title: '在文件中查找', hint: 'Ctrl+Shift+F' })
    expect(paletteEntries.find((entry) => entry.id === 'save-all')).toEqual({ id: 'save-all', title: '全部保存', hint: 'Ctrl+Shift+S' })
    expect(paletteEntries.find((entry) => entry.id === 'save')?.hint).toBe('Ctrl+S')
    expect(paletteEntries.find((entry) => entry.id === 'close-tab')).toEqual({ id: 'close-tab', title: '关闭', hint: 'Ctrl+W' })
    expect(paletteEntries.filter((entry) => entry.title.startsWith('关闭')).map((entry) => entry.title)).toEqual(['关闭', '关闭其他', '关闭已保存的', '关闭全部'])
  })
})
