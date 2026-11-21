import { describe, expect, it } from 'vitest'
import {
  paletteEntries,
  REVEAL_IN_SIDEBAR,
  sidebarMenuItems,
  tabContextItems,
  tabMenuItems,
  visibleLocateItems,
  visiblePaletteEntries,
} from './editor-commands'

describe('tab close commands', () => {
  it('shows the tab menu and the matching palette commands', () => {
    expect(tabMenuItems.map((item) => item.label)).toEqual(['关闭', '关闭其他', '关闭已保存的', '关闭全部'])
    expect(paletteEntries.find((entry) => entry.id === 'find')).toEqual({ id: 'find', title: '在文件中查找', hint: 'Ctrl+Shift+F' })
    expect(paletteEntries.find((entry) => entry.id === 'save-all')).toEqual({ id: 'save-all', title: '全部保存', hint: 'Ctrl+Shift+S' })
    expect(paletteEntries.find((entry) => entry.id === 'save')?.hint).toBe('Ctrl+S')
    expect(paletteEntries.find((entry) => entry.id === 'undo')).toEqual({ id: 'undo', title: '恢复上一轮', hint: '' })
    expect(paletteEntries.find((entry) => entry.id === 'close-tab')).toEqual({ id: 'close-tab', title: '关闭', hint: 'Ctrl+W' })
    expect(paletteEntries.filter((entry) => entry.title.startsWith('关闭')).map((entry) => entry.title)).toEqual(['关闭', '关闭其他', '关闭已保存的', '关闭全部'])
  })
})

describe('reveal and copy path commands', () => {
  it('wires the sidebar, the tab menu, and the palette', () => {
    expect(sidebarMenuItems('dir', true).map((item) => item.label)).toEqual([
      '新建文件',
      '新建文件夹',
      '在资源管理器中显示',
      '复制路径',
      '复制相对路径',
      '重命名',
      '删除',
    ])
    expect(sidebarMenuItems('file', true).map((item) => item.label)).toEqual([
      '在资源管理器中显示',
      '复制路径',
      '复制相对路径',
      '重命名',
      '删除',
    ])
    expect(sidebarMenuItems('file', false).map((item) => item.label)).toEqual(['复制路径', '复制相对路径', '重命名', '删除'])
    expect(sidebarMenuItems('dir', false).some((item) => item.label === '在资源管理器中显示')).toBe(false)
    expect(tabContextItems(true).map((item) => item.label)).toEqual([
      '在侧边栏中显示',
      '在资源管理器中显示',
      '复制路径',
      '复制相对路径',
      '关闭',
      '关闭其他',
      '关闭已保存的',
      '关闭全部',
    ])
    expect(tabContextItems(false).map((item) => item.id)).toEqual(['reveal-sidebar', 'copy-path', 'copy-relative', 'close', 'close-others', 'close-saved', 'close-all'])
    const locateIds = visibleLocateItems(true).map((item) => item.id)
    expect(locateIds).toEqual(['reveal', 'copy-path', 'copy-relative'])
    for (const id of locateIds) {
      expect(paletteEntries.some((entry) => entry.id === id)).toBe(true)
    }
    expect(visiblePaletteEntries(true).filter((entry) => locateIds.includes(entry.id)).map((entry) => entry.title)).toEqual([
      '在资源管理器中显示',
      '复制路径',
      '复制相对路径',
    ])
    expect(visiblePaletteEntries(false).some((entry) => entry.id === 'reveal')).toBe(false)
    expect(visiblePaletteEntries(false).some((entry) => entry.id === 'copy-path')).toBe(true)
    expect(visiblePaletteEntries(false).some((entry) => entry.id === 'copy-relative')).toBe(true)
    expect(REVEAL_IN_SIDEBAR).toBe('在侧边栏中显示')
    expect(paletteEntries.find((entry) => entry.id === 'reveal-sidebar')).toEqual({ id: 'reveal-sidebar', title: REVEAL_IN_SIDEBAR, hint: '' })
    expect(tabContextItems(true).find((item) => item.id === 'reveal-sidebar')?.label).toBe(REVEAL_IN_SIDEBAR)
    expect(tabContextItems(false).some((item) => item.label === REVEAL_IN_SIDEBAR)).toBe(true)
    expect(visiblePaletteEntries(true).some((entry) => entry.id === 'reveal-sidebar' && entry.title === REVEAL_IN_SIDEBAR)).toBe(true)
    expect(visiblePaletteEntries(false).some((entry) => entry.id === 'reveal-sidebar' && entry.title === REVEAL_IN_SIDEBAR)).toBe(true)
    expect(sidebarMenuItems('file', true).some((item) => item.label === REVEAL_IN_SIDEBAR)).toBe(false)
    expect(sidebarMenuItems('dir', false).some((item) => item.label === REVEAL_IN_SIDEBAR)).toBe(false)
  })
})
