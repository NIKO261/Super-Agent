import { useEffect, useMemo, useState } from 'react'
import { AX_HELP } from '../ax/help'
import { rankFuzzy } from '../lib/fuzzy'
import { useIde } from '../model/store'
import { fileListNote, type FileListPhase } from '../search/report'
import { pushTerminal } from '../terminal/bus'
import { currentWorkspace } from '../workspace/active'
import { isDesktop } from '../workspace/desktop'
import { visiblePaletteEntries, type PaletteId } from './editor-commands'
import { locatePath } from './file-locate'

type Row = { id: string; title: string; hint: string; run: () => void }

function runPalette(id: PaletteId) {
  const ide = useIde.getState()
  const path = ide.activePath
  const actions: Record<PaletteId, () => void> = {
    files: () => ide.setPalette('files'),
    find: () => ide.setPalette('find'),
    save: () => void ide.save(),
    'save-all': () => void ide.saveAll(),
    'close-tab': () => { if (path) void ide.closeTab(path) },
    'close-others': () => { if (path) void ide.closeOtherTabs(path) },
    'close-saved': () => void ide.closeSavedTabs(),
    'close-all': () => void ide.closeAllTabs(),
    'reveal-sidebar': () => { void ide.revealInSidebar(path) },
    reveal: () => { void locatePath('reveal', path) },
    'copy-path': () => { void locatePath('copy-path', path) },
    'copy-relative': () => { void locatePath('copy-relative', path) },
    inline: () => ide.askInline(),
    agent: () => ide.focusAgent(),
    terminal: () => ide.toggleTerminal(),
    ax: () => ide.setTerminalMode('ax'),
    ps: () => ide.setTerminalMode('ps'),
    help: () => { ide.focusTerminal(); pushTerminal(`\x1b[90m${AX_HELP}\x1b[0m\r\n`) },
    sidebar: () => ide.toggleSidebar(),
    panel: () => ide.toggleAgent(),
    new: () => ide.newSession(),
    undo: () => void ide.undoAgent(),
    settings: () => ide.setSettingsOpen(true),
    'new-project': () => void ide.newProject(),
    folder: () => void ide.openFolder(),
    reset: () => void ide.resetSample(),
  }
  actions[id]()
}

export function CommandPalette() {
  const mode = useIde((state) => state.palette)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const [files, setFiles] = useState<string[]>([])
  const [listPhase, setListPhase] = useState<FileListPhase>('loading')
  const [listMeta, setListMeta] = useState({ truncated: false, limit: 0, unreadable: 0 })
  const [seenMode, setSeenMode] = useState(mode)
  if (seenMode !== mode) {
    setSeenMode(mode)
    setQuery('')
    setIndex(0)
    if (mode === 'files') setListPhase('loading')
  }

  useEffect(() => {
    if (mode !== 'files') return
    let dead = false
    void currentWorkspace().listFiles().then((listed) => {
      if (dead) return
      setFiles(listed.files.map((item) => item.path))
      setListMeta({ truncated: listed.truncated, limit: listed.limit, unreadable: listed.unreadable })
      setListPhase('ready')
    }).catch(() => {
      if (dead) return
      setFiles([])
      setListMeta({ truncated: false, limit: 0, unreadable: 0 })
      setListPhase('error')
    })
    return () => { dead = true }
  }, [mode])

  const desktop = isDesktop()
  const commands = useMemo<Row[]>(() => visiblePaletteEntries(desktop).map((entry) => ({
    id: entry.id,
    title: entry.title,
    hint: entry.hint,
    run: () => runPalette(entry.id),
  })), [desktop])

  const rows = useMemo(() => {
    if (mode !== 'files') return rankFuzzy(query, commands, (item) => item.title).slice(0, 20)
    return rankFuzzy(query, files, (item) => item).slice(0, 40).map((path) => ({ id: path, title: path, hint: '', run: () => void useIde.getState().openPath(path) }))
  }, [mode, query, files, commands])
  const listNote = mode === 'files'
    ? fileListNote({ phase: listPhase, ...listMeta, matchCount: rows.length, query })
    : null

  function choose(row: Row | undefined) {
    if (!row) return
    useIde.getState().setPalette(null)
    row.run()
  }

  return (
    <>
      <div className="palette-backdrop" onClick={() => useIde.getState().setPalette(null)} />
      <div className="palette" role="dialog" aria-label={mode === 'files' ? '打开文件' : '命令面板'}>
        <input
          autoFocus
          placeholder={mode === 'files' ? '文件名' : '命令'}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setIndex(0)
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setIndex((value) => Math.min(rows.length - 1, value + 1))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setIndex((value) => Math.max(0, value - 1))
            } else if (event.key === 'Enter') {
              event.preventDefault()
              choose(rows[index])
            } else if (event.key === 'Escape') {
              useIde.getState().setPalette(null)
            }
          }}
        />
        <div className="palette-list">
          {rows.map((row, rowIndex) => (
            <button key={row.id} type="button" className={rowIndex === index ? 'command-row active' : 'command-row'} onMouseEnter={() => setIndex(rowIndex)} onClick={() => choose(row)}>
              <span>{row.title}</span>
              {row.hint && <kbd>{row.hint}</kbd>}
            </button>
          ))}
          {rows.length === 0 && <div className="command-row note">{listNote ?? '没有匹配'}</div>}
        </div>
        {listNote && rows.length > 0 && <div className="palette-note">{listNote}</div>}
        <footer>↑↓ 选择 · Enter 执行 · Esc 关闭</footer>
      </div>
    </>
  )
}
