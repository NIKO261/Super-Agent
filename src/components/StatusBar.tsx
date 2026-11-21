import { isDesktop } from '../workspace/desktop'
import { languageOf } from '../lib/language'
import { useIde } from '../model/store'
import { statusEvidence } from '../model/verification'
import { StatusMeter } from './Meter'

export function StatusBar() {
  const path = useIde((state) => state.activePath)
  const line = useIde((state) => state.cursorLine)
  const column = useIde((state) => state.cursorCol)
  const wrap = useIde((state) => state.wrap)
  const running = useIde((state) => state.running)
  const status = useIde((state) => state.status)
  const mode = useIde((state) => state.terminalMode)
  const verification = useIde((state) => state.verification)
  const dirty = useIde((state) => {
    if (!state.activePath) return false
    const buffer = state.buffers[state.activePath]
    return Boolean(buffer && buffer.content !== buffer.saved)
  })
  const evidence = statusEvidence(verification)
  return (
    <footer className="statusbar">
      <span className={running ? 'live' : ''}>{running ? 'Agent 运行中' : status || (isDesktop() ? 'Windows' : '预览')}</span>
      <span>{mode === 'ax' ? 'Ax' : 'PowerShell'}</span>
      <span className="spacer" style={{ flex: 1 }} />
      <StatusMeter />
      {evidence && (
        <span className={evidence.className} title={evidence.title}>
          {evidence.label}
        </span>
      )}
      {path && <span>{path}{dirty ? ' ●' : ''}</span>}
      <button type="button" className={wrap ? 'status-btn on' : 'status-btn'} aria-pressed={wrap} onClick={() => useIde.getState().setWrap(!wrap)} title={wrap ? '关闭自动换行' : '打开自动换行'}>
        换行
      </button>
      <span>{path ? languageOf(path) : '纯文本'}</span>
      <span>Ln {line}, Col {column}</span>
    </footer>
  )
}
