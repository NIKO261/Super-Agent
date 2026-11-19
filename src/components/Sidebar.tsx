import { ChevronDown, ChevronRight, File, FilePlus, Folder, FolderOpen, FolderPlus, Locate, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useIde } from '../model/store'
import { isDesktop } from '../workspace/desktop'
import { dirtyUnder, workspaceTitle } from '../workspace/project'
import type { DirEntry } from '../workspace/types'
import { isLocateAction, REVEAL_IN_SIDEBAR, sidebarMenuItems } from './editor-commands'
import { locatePath } from './file-locate'
import { revealTreeRow } from './tree-reveal'

const emptyEntries: DirEntry[] = []

export function Sidebar({ width }: { width: number }) {
  const composer = useIde((state) => state.composer)
  const label = useIde((state) => workspaceTitle(state.settings))
  const treeReveal = useIde((state) => state.treeReveal)
  const treeRef = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; entry: DirEntry } | null>(null)

  useEffect(() => {
    const close = () => setMenu(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [])

  useEffect(() => {
    if (!treeReveal) return
    const root = treeRef.current
    if (!root) return
    revealTreeRow(root, treeReveal.path)
  }, [treeReveal])

  return (
    <aside className="sidebar" style={{ width }}>
      <div className="side-head">
        <strong>文件</strong>
        <span className="side-name" title={label}>{label}</span>
        <span className="spacer" />
        <button type="button" className="icon-btn" title={REVEAL_IN_SIDEBAR} onClick={() => void useIde.getState().revealInSidebar()}>
          <Locate size={15} />
        </button>
        <button type="button" className="icon-btn" title="新建文件" onClick={() => useIde.getState().createEntry('file', '')}>
          <FilePlus size={15} />
        </button>
        <button type="button" className="icon-btn" title="新建文件夹" onClick={() => useIde.getState().createEntry('dir', '')}>
          <FolderPlus size={15} />
        </button>
      </div>
      {composer && composer.dir === '' && composer.kind !== 'rename' && <Composer />}
      <div className="tree" ref={treeRef}>
        <Branch dir="" depth={0} onMenu={setMenu} />
      </div>
      {menu && (
        <div className="menu" style={{ left: menu.x, top: menu.y }} onClick={(event) => event.stopPropagation()}>
          {sidebarMenuItems(menu.entry.kind, isDesktop()).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                const entry = menu.entry
                setMenu(null)
                if (isLocateAction(item.id)) {
                  void locatePath(item.id, entry.path)
                  return
                }
                if (item.id === 'new-file') {
                  useIde.getState().createEntry('file', entry.path)
                  return
                }
                if (item.id === 'new-folder') {
                  useIde.getState().createEntry('dir', entry.path)
                  return
                }
                if (item.id === 'rename') {
                  useIde.getState().startRename(entry.path)
                  return
                }
                if (item.id !== 'delete') return
                const path = entry.path
                // A quit, switch, tab, or delete sheet already owns the decision.
                if (useIde.getState().leavePrompt) return
                const dirty = dirtyUnder(useIde.getState().buffers, path)
                // Dirty deletes use only the in-app leave sheet. Clean deletes use only this confirm.
                if (dirty.length > 0) {
                  void useIde.getState().deletePath(path)
                  return
                }
                const what = entry.kind === 'dir' ? `文件夹 ${path} 和里面的所有内容` : path
                if (window.confirm(`删除 ${what}？这不能撤销。`)) void useIde.getState().deletePath(path)
              }}
            >
              {item.id === 'delete' ? <><Trash2 size={13} /> {item.label}</> : item.label}
            </button>
          ))}
        </div>
      )}
    </aside>
  )
}

function Branch({ dir, depth, onMenu }: { dir: string; depth: number; onMenu: (menu: { x: number; y: number; entry: DirEntry }) => void }) {
  const items = useIde((state) => state.entries[dir] ?? emptyEntries)
  const expanded = useIde((state) => state.expanded)
  const active = useIde((state) => state.activePath)
  const revealed = useIde((state) => state.treeReveal?.path ?? null)
  const composer = useIde((state) => state.composer)
  return (
    <>
      {items.map((entry) => {
        const open = expanded[entry.path]
        return (
          <div key={entry.path}>
            <button
              type="button"
              className={active === entry.path || revealed === entry.path ? 'tree-row active' : 'tree-row'}
              data-tree-path={entry.path}
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => {
                if (entry.kind === 'dir') void useIde.getState().toggleDir(entry.path)
                else void useIde.getState().openPath(entry.path)
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                onMenu({ x: event.clientX, y: event.clientY, entry })
              }}
            >
              <span className="chev">
                {entry.kind === 'dir' ? open ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : null}
              </span>
              {entry.kind === 'dir' ? open ? <FolderOpen size={14} /> : <Folder size={14} /> : <File size={14} />}
              <em>{entry.name}</em>
            </button>
            {composer?.kind === 'rename' && composer.from === entry.path && <Composer />}
            {composer && composer.dir === entry.path && composer.kind !== 'rename' && open && <Composer />}
            {entry.kind === 'dir' && open && <Branch dir={entry.path} depth={depth + 1} onMenu={onMenu} />}
          </div>
        )
      })}
    </>
  )
}

function Composer() {
  const composer = useIde((state) => state.composer)
  if (!composer) return null
  return (
    <form
      className="composer-row"
      onSubmit={(event) => {
        event.preventDefault()
        void useIde.getState().commitComposer()
      }}
    >
      <input
        autoFocus
        aria-label={composer.kind === 'rename' ? '重命名' : '新建'}
        value={composer.value}
        onChange={(event) => useIde.getState().setComposerValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') useIde.getState().cancelComposer()
        }}
        onBlur={() => useIde.getState().cancelComposer()}
      />
    </form>
  )
}
