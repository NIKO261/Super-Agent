import { useEffect, useMemo, useState } from 'react'
import { AX_HELP } from '../ax/help'
import { rankFuzzy } from '../lib/fuzzy'
import { useIde } from '../model/store'
import { pushTerminal } from '../terminal/bus'
import { currentWorkspace } from '../workspace/active'
import { paletteEntries, type PaletteId } from './editor-commands'

type Row = { id: string; title: string; hint: string; run: () => void }

function runPalette(id: PaletteId) {
  const ide = useIde.getState()
  const path = ide.activePath
  const actions: Record<PaletteId, () => void> = {
    files: () => ide.setPalette('files'),
    save: () => void ide.save(),
    'save-all': () => void ide.saveAll(),
    'close-tab': () => { if (path) void ide.closeTab(path) },
    'close-others': () => { if (path) void ide.closeOtherTabs(path) },
    'close-saved': () => void ide.closeSavedTabs(),
    'close-all': () => void ide.closeAllTabs(),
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
  const [seenMode, setSeenMode] = useState(mode)
  if (seenMode !== mode) {
    setSeenMode(mode)
    setQuery('')
    setIndex(0)
  }

  useEffect(() => {
    if (mode !== 'files') return
    void currentWorkspace().listAll().then((items) => setFiles(items.map((item) => item.path))).catch(() => setFiles([]))
  }, [mode])

  const commands = useMemo<Row[]>(() => paletteEntries.map((entry) => ({
    id: entry.id,
    title: entry.title,
    hint: entry.hint,
    run: () => runPalette(entry.id),
  })), [])

  const rows = mode === 'files'
    ? rankFuzzy(query, files, (item) => item).slice(0, 40).map((path) => ({ id: path, title: path, hint: '', run: () => void useIde.getState().openPath(path) }))
    : rankFuzzy(query, commands, (item) => item.title).slice(0, 20)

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
          {rows.length === 0 && <div className="command-row">没有匹配</div>}
        </div>
        <footer>↑↓ 选择 · Enter 执行 · Esc 关闭</footer>
      </div>
    </>
  )
}
