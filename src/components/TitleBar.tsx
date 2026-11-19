import { Minus, Square, X } from 'lucide-react'
import { modelLabel } from '../agent/catalog'
import { formatTokens } from '../agent/usage'
import { isDesktop } from '../workspace/desktop'
import { useIde } from '../model/store'
import { workspaceTitle } from '../workspace/project'

export function TitleBar() {
  const label = useIde((state) => workspaceTitle(state.settings))
  const model = useIde((state) => state.settings.model)
  const modelName = modelLabel(model)
  const contextWindow = useIde((state) => state.settings.contextWindow ?? 32768)
  return (
    <header className="titlebar">
      <svg className="mark" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.5 13 8 2.5 13.5 13" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <path d="M4.4 9.5h7.2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      <div className="brand" data-tauri-drag-region>
        <strong>SUPER AGENT</strong>
        <span>{label}</span>
      </div>
      <div className="drag" data-tauri-drag-region />
      <div className="project-actions">
        <button type="button" onClick={() => void useIde.getState().newProject()}>新建项目</button>
        <button type="button" onClick={() => void useIde.getState().openFolder()}>打开文件夹</button>
      </div>
      <button type="button" className="model-chip" onClick={() => useIde.getState().setSettingsOpen(true)} title={modelName === model ? '模型设置' : model}>
        <span>{modelName}</span>
        <em>{formatTokens(contextWindow)}</em>
      </button>
      {isDesktop() && (
        <>
          <button type="button" className="win-btn" aria-label="最小化" onClick={() => void windowAction('min')}>
            <Minus size={14} />
          </button>
          <button type="button" className="win-btn" aria-label="最大化" onClick={() => void windowAction('max')}>
            <Square size={12} />
          </button>
          <button type="button" className="win-btn close" aria-label="关闭" onClick={() => void windowAction('close')}>
            <X size={14} />
          </button>
        </>
      )}
    </header>
  )
}

async function windowAction(action: 'min' | 'max' | 'close') {
  const { getCurrentWindow } = await import('@tauri-apps/api/window')
  const current = getCurrentWindow()
  if (action === 'min') await current.minimize()
  if (action === 'max') await current.toggleMaximize()
  if (action === 'close') await current.close()
}
