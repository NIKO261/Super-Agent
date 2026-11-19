import { revealAvailable, type LocateActionId } from '../workspace/locate'

/** Shown in the palette, the tab menu, and the sidebar header. In-app tree only. */
export const REVEAL_IN_SIDEBAR = '在侧边栏中显示'

/** Command palette rows. The palette renders these titles and hints. */
export const paletteEntries = [
  { id: 'files', title: '打开文件', hint: 'Ctrl+P' },
  { id: 'find', title: '在文件中查找', hint: 'Ctrl+Shift+F' },
  { id: 'save', title: '保存', hint: 'Ctrl+S' },
  { id: 'save-all', title: '全部保存', hint: 'Ctrl+Shift+S' },
  { id: 'close-tab', title: '关闭', hint: 'Ctrl+W' },
  { id: 'close-others', title: '关闭其他', hint: '' },
  { id: 'close-saved', title: '关闭已保存的', hint: '' },
  { id: 'close-all', title: '关闭全部', hint: '' },
  { id: 'reveal-sidebar', title: REVEAL_IN_SIDEBAR, hint: '' },
  { id: 'reveal', title: '在资源管理器中显示', hint: '' },
  { id: 'copy-path', title: '复制路径', hint: '' },
  { id: 'copy-relative', title: '复制相对路径', hint: '' },
  { id: 'inline', title: '改写选区', hint: 'Ctrl+K' },
  { id: 'agent', title: '聚焦 Agent', hint: 'Ctrl+L' },
  { id: 'terminal', title: '切换终端', hint: 'Ctrl+`' },
  { id: 'ax', title: '终端切到 Ax', hint: '' },
  { id: 'ps', title: '终端切到 PowerShell', hint: '' },
  { id: 'help', title: '在终端显示 Ax 语法', hint: 'help' },
  { id: 'sidebar', title: '切换资源管理器', hint: 'Ctrl+B' },
  { id: 'panel', title: '切换 Agent 面板', hint: 'Ctrl+\\' },
  { id: 'new', title: '新的 Agent 对话', hint: '' },
  { id: 'undo', title: '撤销 Agent 的上一轮修改', hint: '' },
  { id: 'settings', title: '模型设置', hint: '' },
  { id: 'new-project', title: '新建项目', hint: '' },
  { id: 'folder', title: '打开文件夹', hint: '' },
  { id: 'reset', title: '重置示例项目 lumen', hint: '' },
] as const

export type PaletteId = (typeof paletteEntries)[number]['id']

/** Right-click menu on an editor tab. Same order as the palette close actions. */
export const tabMenuItems = [
  { id: 'close', label: '关闭' },
  { id: 'close-others', label: '关闭其他' },
  { id: 'close-saved', label: '关闭已保存的' },
  { id: 'close-all', label: '关闭全部' },
] as const

export type TabMenuId = (typeof tabMenuItems)[number]['id']

export type SidebarRevealId = 'reveal-sidebar'

export const locateMenuItems = [
  { id: 'reveal', label: '在资源管理器中显示', desktopOnly: true },
  { id: 'copy-path', label: '复制路径', desktopOnly: false },
  { id: 'copy-relative', label: '复制相对路径', desktopOnly: false },
] as const satisfies readonly { id: LocateActionId; label: string; desktopOnly: boolean }[]

const locateIds = new Set<string>(locateMenuItems.map((item) => item.id))

export function isLocateAction(id: string): id is LocateActionId {
  return locateIds.has(id)
}

export function visibleLocateItems(desktop: boolean) {
  return locateMenuItems.filter((item) => !item.desktopOnly || revealAvailable(desktop))
}

export function visiblePaletteEntries(desktop: boolean) {
  if (revealAvailable(desktop)) return paletteEntries
  return paletteEntries.filter((entry) => entry.id !== 'reveal')
}

export type SidebarMenuId = 'new-file' | 'new-folder' | LocateActionId | 'rename' | 'delete'

export function sidebarMenuItems(kind: 'file' | 'dir', desktop: boolean): { id: SidebarMenuId; label: string }[] {
  const create: { id: SidebarMenuId; label: string }[] = kind === 'dir'
    ? [{ id: 'new-file', label: '新建文件' }, { id: 'new-folder', label: '新建文件夹' }]
    : []
  return [
    ...create,
    ...visibleLocateItems(desktop).map((item) => ({ id: item.id, label: item.label })),
    { id: 'rename', label: '重命名' },
    { id: 'delete', label: '删除' },
  ]
}

export function tabContextItems(desktop: boolean): { id: SidebarRevealId | LocateActionId | TabMenuId; label: string }[] {
  return [
    { id: 'reveal-sidebar', label: REVEAL_IN_SIDEBAR },
    ...visibleLocateItems(desktop).map((item) => ({ id: item.id, label: item.label })),
    ...tabMenuItems,
  ]
}
