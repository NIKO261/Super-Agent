import { useEffect, useMemo, useState } from 'react'
import { AX_HELP } from '../ax/help'
import { rankFuzzy } from '../lib/fuzzy'
import { useIde } from '../model/store'
import { pushTerminal } from '../terminal/bus'
import { currentWorkspace } from '../workspace/active'

type Row = { id: string; title: string; hint: string; run: () => void }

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

  const commands = useMemo<Row[]>(() => [
    { id: 'files', title: '打开文件', hint: 'Ctrl+P', run: () => useIde.getState().setPalette('files') },
    { id: 'save', title: '保存', hint: 'Ctrl+S', run: () => void useIde.getState().save() },
    { id: 'inline', title: '改写选区', hint: 'Ctrl+K', run: () => useIde.getState().askInline() },
    { id: 'agent', title: '聚焦 Agent', hint: 'Ctrl+L', run: () => useIde.getState().focusAgent() },
    { id: 'terminal', title: '切换终端', hint: 'Ctrl+`', run: () => useIde.getState().toggleTerminal() },
    { id: 'ax', title: '终端切到 Ax', hint: '', run: () => useIde.getState().setTerminalMode('ax') },
    { id: 'ps', title: '终端切到 PowerShell', hint: '', run: () => useIde.getState().setTerminalMode('ps') },
    { id: 'help', title: '在终端显示 Ax 语法', hint: 'help', run: () => { useIde.getState().focusTerminal(); pushTerminal(`\x1b[90m${AX_HELP}\x1b[0m\r\n`) } },
    { id: 'sidebar', title: '切换资源管理器', hint: 'Ctrl+B', run: () => useIde.getState().toggleSidebar() },
    { id: 'panel', title: '切换 Agent 面板', hint: 'Ctrl+\\', run: () => useIde.getState().toggleAgent() },
    { id: 'new', title: '新的 Agent 对话', hint: '', run: () => useIde.getState().newSession() },
    { id: 'undo', title: '撤销 Agent 的上一轮修改', hint: '', run: () => void useIde.getState().undoAgent() },
    { id: 'settings', title: '模型设置', hint: '', run: () => useIde.getState().setSettingsOpen(true) },
    { id: 'new-project', title: '新建项目', hint: '', run: () => void useIde.getState().newProject() },
    { id: 'folder', title: '打开文件夹', hint: '', run: () => void useIde.getState().openFolder() },
    { id: 'reset', title: '重置示例项目 lumen', hint: '', run: () => void useIde.getState().resetSample() },
  ], [])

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
