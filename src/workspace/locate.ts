import { normalizePath } from '../lib/paths'
import type { LocatedPath } from './types'

export type LocateActionId = 'reveal' | 'copy-path' | 'copy-relative'

export const REVEAL_DESKTOP_ONLY = '在资源管理器中显示只在 Windows 桌面版里可用'
export const NO_ACTIVE_FILE = '没有打开的文件'

export function revealAvailable(desktop: boolean): boolean {
  return desktop
}

/** Join a workspace root and a relative path. An empty root has no disk location, so the workspace path is the result. */
export function absoluteWorkspacePath(root: string, relative: string): string {
  const rel = normalizePath(relative)
  const trimmed = root.trim().replace(/[\\/]+$/, '')
  if (!trimmed) return rel
  const windows = trimmed.includes('\\') || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\')
  const sep = windows ? '\\' : '/'
  const base = windows ? trimmed.replaceAll('/', '\\') : trimmed.replaceAll('\\', '/')
  if (!rel) return base
  const child = windows ? rel.replaceAll('/', '\\') : rel
  return `${base}${sep}${child}`
}

/** True when `absolute` is the workspace root or a path inside it. Sibling prefixes such as `lumen-extra` do not count. */
export function pathInsideRoot(root: string, absolute: string): boolean {
  if (!absolute || absolute.includes('\0') || absolute.includes('\n') || absolute.includes('\r')) return false
  const full = absolute.replaceAll('\\', '/').replace(/\/+$/, '')
  if (full.split('/').some((part) => part === '..' || part === '.')) return false
  const trimmed = root.trim()
  if (!trimmed) {
    if (/^[A-Za-z]:/.test(full) || full.startsWith('//') || full.startsWith('/')) return false
    return !full.includes(':')
  }
  const base = trimmed.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
  const target = full.toLowerCase()
  return target === base || target.startsWith(`${base}/`)
}

export function locateMessage(error: unknown, path: string): string {
  const message = errorText(error)
  if (message.includes('escapes workspace')) return '路径超出了工作区'
  if (message.includes('bad path')) return '路径不合法'
  if (message.includes('Windows 桌面版')) return REVEAL_DESKTOP_ONLY
  if (
    message.includes('not found')
    || message.includes('os error 2')
    || message.toLowerCase().includes('no such file')
    || message.toLowerCase().includes('cannot find the file')
  ) {
    return `找不到 ${path}`
  }
  return message || `找不到 ${path}`
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message
  return ''
}

export type LocateDeps = {
  desktop: boolean
  locate: (path: string) => Promise<LocatedPath>
  reveal: (path: string) => Promise<void>
  writeText: (text: string) => Promise<void>
}

export type LocateOutcome = {
  status: string
  copied?: string
}

/**
 * Copy or reveal one workspace path. Reads the location only: callers must not save, reload, or drop editor text.
 * Reveal is a no-op message outside the Windows desktop app.
 */
export async function performLocate(action: LocateActionId, path: string | null, deps: LocateDeps): Promise<LocateOutcome> {
  if (!path) return { status: NO_ACTIVE_FILE }
  let target: string
  try {
    target = normalizePath(path)
  } catch (error) {
    return { status: locateMessage(error, path) }
  }
  if (!target) return { status: NO_ACTIVE_FILE }
  if (action === 'reveal') {
    if (!revealAvailable(deps.desktop)) return { status: REVEAL_DESKTOP_ONLY }
    try {
      await deps.reveal(target)
    } catch (error) {
      return { status: locateMessage(error, path) }
    }
    return { status: '已在资源管理器中显示' }
  }
  let located: LocatedPath
  try {
    located = await deps.locate(target)
  } catch (error) {
    return { status: locateMessage(error, path) }
  }
  let relative = ''
  try {
    relative = normalizePath(located.relative)
  } catch (error) {
    return { status: locateMessage(error, path) }
  }
  if (!pathInsideRoot(located.root, located.absolute)) return { status: '路径超出了工作区' }
  const text = action === 'copy-path' ? located.absolute : relative
  if (!text) return { status: NO_ACTIVE_FILE }
  try {
    await deps.writeText(text)
  } catch {
    return { status: '没能复制路径' }
  }
  return { status: action === 'copy-path' ? '已复制路径' : '已复制相对路径', copied: text }
}

type CopySurface = {
  value: string
  style: { position: string; left: string }
  setAttribute(name: string, value: string): void
  select(): void
  remove(): void
}

type CopyDocument = {
  createElement(tag: string): CopySurface
  body: { appendChild(node: object): void }
  execCommand(command: string): boolean
}

/** Last resort when `navigator.clipboard.writeText` is missing or the webview rejects it. */
export function copyViaTextarea(text: string, doc: CopyDocument): boolean {
  const area = doc.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', 'true')
  area.style.position = 'fixed'
  area.style.left = '-9999px'
  doc.body.appendChild(area)
  area.select()
  try {
    return doc.execCommand('copy')
  } finally {
    area.remove()
  }
}

export function fallbackCopy(text: string): boolean {
  if (typeof document === 'undefined' || document.body == null || typeof document.execCommand !== 'function') return false
  const body = document.body
  return copyViaTextarea(text, {
    createElement: (tag) => document.createElement(tag) as HTMLTextAreaElement,
    body: { appendChild: (node) => { body.appendChild(node as Node) } },
    execCommand: (command) => document.execCommand(command),
  })
}

export async function copyText(
  text: string,
  clipboard: { writeText(text: string): Promise<void> } | null,
  fallback: (text: string) => boolean,
): Promise<void> {
  if (clipboard) {
    try {
      await clipboard.writeText(text)
      return
    } catch {
      // A webview can reject the async clipboard after the click already awaited path resolution.
    }
  }
  if (!fallback(text)) throw new Error('copy failed')
}

export async function copyToClipboard(text: string): Promise<void> {
  const clipboard = typeof navigator !== 'undefined' && navigator.clipboard?.writeText
    ? { writeText: (value: string) => navigator.clipboard.writeText(value) }
    : null
  await copyText(text, clipboard, fallbackCopy)
}
