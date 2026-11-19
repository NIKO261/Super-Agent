import { afterEach, describe, expect, it, vi } from 'vitest'
import { locatePath } from '../components/file-locate'
import { replaceWithSample, setWorkspace } from './active'
import {
  absoluteWorkspacePath,
  copyText,
  copyViaTextarea,
  fallbackCopy,
  pathInsideRoot,
  performLocate,
  revealAvailable,
  REVEAL_DESKTOP_ONLY,
} from './locate'
import { MemoryWorkspace } from './memory'
import { useIde } from '../model/store'

describe('workspace path text', () => {
  it('builds an absolute path and a workspace-relative path', () => {
    expect(absoluteWorkspacePath('C:\\work\\lumen', 'src/a.js')).toBe('C:\\work\\lumen\\src\\a.js')
    expect(absoluteWorkspacePath('C:/work/lumen', 'src/a.js')).toBe('C:\\work\\lumen\\src\\a.js')
    expect(absoluteWorkspacePath('/home/niko/lumen', 'src/a.js')).toBe('/home/niko/lumen/src/a.js')
    expect(absoluteWorkspacePath('', 'src/a.js')).toBe('src/a.js')
    expect(absoluteWorkspacePath('C:\\work\\lumen', 'src/a.js')).not.toBe('src/a.js')
  })

  it('rejects a path that leaves the workspace, including a sibling prefix', () => {
    expect(pathInsideRoot('C:\\work\\lumen', 'C:\\work\\lumen\\src\\a.js')).toBe(true)
    expect(pathInsideRoot('C:/work/lumen', 'C:\\work\\lumen\\src\\a.js')).toBe(true)
    expect(pathInsideRoot('C:\\work\\lumen', 'C:\\work\\lumen-extra\\a.js')).toBe(false)
    expect(pathInsideRoot('C:\\work\\lumen', 'C:\\work\\secret\\a.js')).toBe(false)
    expect(pathInsideRoot('C:\\work\\lumen', 'C:\\work\\lumen\\..\\secret')).toBe(false)
    expect(pathInsideRoot('', 'src/a.js')).toBe(true)
    expect(pathInsideRoot('', 'C:\\secret\\a.js')).toBe(false)
    expect(() => absoluteWorkspacePath('C:\\work\\lumen', '../secret')).toThrow('escapes workspace')
    expect(() => absoluteWorkspacePath('C:\\work\\lumen', 'C:/windows')).toThrow('bad path')
  })
})

describe('locate and reveal', () => {
  const idle = async () => undefined

  it('knows reveal is only available in the desktop app', () => {
    expect(revealAvailable(true)).toBe(true)
    expect(revealAvailable(false)).toBe(false)
    expect(REVEAL_DESKTOP_ONLY).toBe('在资源管理器中显示只在 Windows 桌面版里可用')
  })

  it('copies the absolute or relative path and does not reveal', async () => {
    const reveal = vi.fn(idle)
    const writeText = vi.fn(idle)
    const locate = vi.fn(async () => ({
      absolute: 'C:\\work\\lumen\\src\\a.js',
      relative: 'src/a.js',
      kind: 'file' as const,
      root: 'C:\\work\\lumen',
    }))
    const absolute = await performLocate('copy-path', 'src/a.js', { desktop: true, locate, reveal, writeText })
    const relative = await performLocate('copy-relative', 'src/a.js', { desktop: false, locate, reveal, writeText })
    expect(absolute).toEqual({ status: '已复制路径', copied: 'C:\\work\\lumen\\src\\a.js' })
    expect(relative).toEqual({ status: '已复制相对路径', copied: 'src/a.js' })
    expect(reveal).not.toHaveBeenCalled()
  })

  it('reveals on the desktop and explains why the browser cannot', async () => {
    const reveal = vi.fn(idle)
    const locate = vi.fn(idle)
    const writeText = vi.fn(idle)
    const shown = await performLocate('reveal', 'src/a.js', { desktop: true, locate, reveal, writeText })
    expect(shown.status).toBe('已在资源管理器中显示')
    expect(reveal).toHaveBeenCalledWith('src/a.js')
    expect(locate).not.toHaveBeenCalled()
    const browser = await performLocate('reveal', 'src/a.js', { desktop: false, locate, reveal, writeText })
    expect(browser.status).toBe('在资源管理器中显示只在 Windows 桌面版里可用')
    expect(reveal).toHaveBeenCalledTimes(1)
    expect(writeText).not.toHaveBeenCalled()
  })

  it('does nothing noisy when there is no active file', async () => {
    const reveal = vi.fn(idle)
    const locate = vi.fn(idle)
    const none = await performLocate('copy-path', null, { desktop: true, locate, reveal, writeText: idle })
    const blank = await performLocate('reveal', '', { desktop: true, locate, reveal, writeText: idle })
    expect(none.status).toBe('没有打开的文件')
    expect(blank.status).toBe('没有打开的文件')
    expect(reveal).not.toHaveBeenCalled()
    expect(locate).not.toHaveBeenCalled()
  })

  it('rejects an escape, a path outside the root, and a missing target', async () => {
    const reveal = vi.fn(idle)
    const writeText = vi.fn(idle)
    const escaped = await performLocate('copy-path', '../secret', {
      desktop: true,
      locate: vi.fn(idle),
      reveal,
      writeText,
    })
    expect(escaped.status).toBe('路径超出了工作区')
    const outside = await performLocate('copy-relative', 'a.js', {
      desktop: true,
      locate: async () => ({ absolute: 'C:\\secret\\a.js', relative: 'a.js', kind: 'file', root: 'C:\\work\\lumen' }),
      reveal,
      writeText,
    })
    expect(outside.status).toBe('路径超出了工作区')
    const sibling = await performLocate('copy-path', 'a.js', {
      desktop: true,
      locate: async () => ({ absolute: 'C:\\work\\lumen-extra\\a.js', relative: 'a.js', kind: 'file', root: 'C:\\work\\lumen' }),
      reveal,
      writeText,
    })
    expect(sibling.status).toBe('路径超出了工作区')
    const missing = await performLocate('reveal', 'gone.js', {
      desktop: true,
      locate: vi.fn(idle),
      reveal: async () => { throw new Error('not found gone.js') },
      writeText,
    })
    expect(missing.status).toBe('找不到 gone.js')
    const bad = await performLocate('copy-path', 'C:/windows/notepad.exe', {
      desktop: true,
      locate: vi.fn(idle),
      reveal,
      writeText,
    })
    expect(bad.status).toBe('路径不合法')
    expect(writeText).not.toHaveBeenCalled()
  })

  it('reads a memory file without changing its bytes', async () => {
    const workspace = new MemoryWorkspace({ 'src/a.js': 'keep', 'notes/a.txt': 'inside' })
    workspace.root = 'C:\\work\\lumen'
    const write = vi.spyOn(workspace, 'write')
    const remove = vi.spyOn(workspace, 'remove')
    expect(await workspace.locate('src/a.js')).toEqual({
      absolute: 'C:\\work\\lumen\\src\\a.js',
      relative: 'src/a.js',
      kind: 'file',
      root: 'C:\\work\\lumen',
    })
    expect(await workspace.locate('notes')).toEqual({
      absolute: 'C:\\work\\lumen\\notes',
      relative: 'notes',
      kind: 'dir',
      root: 'C:\\work\\lumen',
    })
    await expect(workspace.locate('../secret')).rejects.toThrow('escapes workspace')
    await expect(workspace.locate('missing.js')).rejects.toThrow('not found missing.js')
    await expect(workspace.reveal('src/a.js')).rejects.toThrow('在资源管理器中显示只在 Windows 桌面版里可用')
    expect(write).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(await workspace.read('src/a.js')).toBe('keep')
    expect(await workspace.read('notes/a.txt')).toBe('inside')
  })
})

describe('clipboard', () => {
  it('prefers writeText and falls back when that rejects', async () => {
    const written: string[] = []
    await copyText('src/a.js', { writeText: async (text) => { written.push(text) } }, () => false)
    expect(written).toEqual(['src/a.js'])
    let fallback = ''
    await copyText('C:\\a.js', { writeText: async () => { throw new Error('denied') } }, (text) => {
      fallback = text
      return true
    })
    expect(fallback).toBe('C:\\a.js')
    await expect(copyText('x', null, () => false)).rejects.toThrow('copy failed')
    expect(fallbackCopy('src/a.js')).toBe(false)
  })

  it('copies through a textarea when asked', () => {
    let removed = false
    let selected = false
    let value = ''
    const ok = copyViaTextarea('src/a.js', {
      createElement: () => ({
        get value() { return value },
        set value(next: string) { value = next },
        style: { position: '', left: '' },
        setAttribute: () => undefined,
        select: () => { selected = true },
        remove: () => { removed = true },
      }),
      body: { appendChild: () => undefined },
      execCommand: (command) => command === 'copy',
    })
    expect(ok).toBe(true)
    expect(value).toBe('src/a.js')
    expect(selected).toBe(true)
    expect(removed).toBe(true)
  })
})

describe('locatePath leaves the editor alone', () => {
  afterEach(() => {
    replaceWithSample()
    useIde.setState({
      tabs: [],
      activePath: null,
      buffers: {},
      status: '',
    })
  })

  it('copies paths for a dirty buffer and does not reload or save it', async () => {
    const workspace = new MemoryWorkspace({ 'src/a.js': 'disk' })
    workspace.root = 'D:\\repo'
    setWorkspace(workspace)
    useIde.setState({
      tabs: ['src/a.js'],
      activePath: 'src/a.js',
      buffers: { 'src/a.js': { content: 'unsaved', saved: 'disk' } },
      status: '',
    })
    const write = vi.spyOn(workspace, 'write')
    const copied: string[] = []
    const absolute = await locatePath('copy-path', 'src/a.js', async (text) => { copied.push(text) })
    const relative = await locatePath('copy-relative', 'src/a.js', async (text) => { copied.push(text) })
    const reveal = await locatePath('reveal', 'src/a.js')
    const missing = await locatePath('copy-path', null)
    expect(absolute.copied).toBe('D:\\repo\\src\\a.js')
    expect(relative.copied).toBe('src/a.js')
    expect(reveal.status).toBe('在资源管理器中显示只在 Windows 桌面版里可用')
    expect(missing.status).toBe('没有打开的文件')
    expect(useIde.getState().buffers['src/a.js']).toEqual({ content: 'unsaved', saved: 'disk' })
    expect(useIde.getState().tabs).toEqual(['src/a.js'])
    expect(useIde.getState().activePath).toBe('src/a.js')
    expect(await workspace.read('src/a.js')).toBe('disk')
    expect(write).not.toHaveBeenCalled()
    expect(copied).toEqual(['D:\\repo\\src\\a.js', 'src/a.js'])
  })
})
