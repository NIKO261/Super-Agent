import { useEffect, useState } from 'react'
import { AgentPanel } from './components/AgentPanel'
import { CommandPalette } from './components/CommandPalette'
import { EditorPane } from './components/EditorPane'
import { SettingsDialog } from './components/SettingsDialog'
import { Sidebar } from './components/Sidebar'
import { StatusBar } from './components/StatusBar'
import { TerminalPane } from './components/TerminalPane'
import { TitleBar } from './components/TitleBar'
import { WorkspaceDialogs } from './components/WorkspaceDialogs'
import { fitPanes } from './layout/panes'
import { flushPersistedState, useIde } from './model/store'
import { cancelAllExec, isDesktop, ptyKill, releaseDesktopProcesses } from './workspace/desktop'
import { dirtyPaths } from './workspace/project'
import { installCloseGuard } from './window/close-guard'

export default function App() {
  const sidebarOpen = useIde((state) => state.sidebarOpen)
  const agentOpen = useIde((state) => state.agentOpen)
  const terminalOpen = useIde((state) => state.terminalOpen)
  const sidebarWidth = useIde((state) => state.sidebarWidth)
  const agentWidth = useIde((state) => state.agentWidth)
  const terminalHeight = useIde((state) => state.terminalHeight)
  const palette = useIde((state) => state.palette)
  const settingsOpen = useIde((state) => state.settingsOpen)
  const [viewport, setViewport] = useState(() => window.innerWidth)
  const fitted = fitPanes({ viewport, sidebarOpen, agentOpen, sidebarWidth, agentWidth })

  useEffect(() => {
    const onResize = () => setViewport(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    void useIde.getState().boot()
  }, [])

  useEffect(() => {
    let stop: () => void = () => undefined
    let dead = false
    void installCloseGuard({
      isDesktop: isDesktop(),
      dirtyPaths: () => dirtyPaths(useIde.getState().buffers),
      ask: (paths) => useIde.getState().askToLeave(paths, 'quit'),
      discard: () => {
        useIde.getState().stop()
        useIde.getState().discardUnsaved()
      },
      save: () => useIde.getState().saveAll(),
      shutdown: () =>
        releaseDesktopProcesses({
          stop: () => useIde.getState().stop(),
          cancelExec: () => cancelAllExec(),
          killPty: () => ptyKill(),
        }),
      close: async () => {
        // Last keystrokes sit behind a 250ms debounce. Write them before the webview goes away.
        // Discard has already put dirty buffers back, so this flush does not resurrect them.
        // Save has written that snapshot; keystrokes that landed during the write stay drafts.
        flushPersistedState()
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        await getCurrentWindow().close()
      },
      listen: async (handler) => {
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        return getCurrentWindow().onCloseRequested(handler)
      },
    }).then((unlisten) => {
      if (dead) unlisten()
      else stop = unlisten
    })
    return () => {
      dead = true
      stop()
    }
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase()
      const meta = event.ctrlKey || event.metaKey
      if (!meta && event.key !== 'Escape') return
      if (meta && key === 's') {
        event.preventDefault()
        event.stopPropagation()
        void useIde.getState().save()
      } else if (meta && event.shiftKey && key === 'p') {
        event.preventDefault()
        event.stopPropagation()
        useIde.getState().setPalette('command')
      } else if (meta && key === 'p') {
        event.preventDefault()
        event.stopPropagation()
        useIde.getState().setPalette('files')
      } else if (meta && key === 'l') {
        event.preventDefault()
        useIde.getState().focusAgent()
      } else if (meta && key === 'b') {
        event.preventDefault()
        useIde.getState().toggleSidebar()
      } else if (meta && key === '\\') {
        event.preventDefault()
        useIde.getState().toggleAgent()
      } else if (meta && (key === '`' || event.code === 'Backquote')) {
        event.preventDefault()
        useIde.getState().toggleTerminal()
      } else if (meta && key === 'k') {
        event.preventDefault()
        event.stopPropagation()
        useIde.getState().askInline()
      } else if (meta && key === 'w') {
        event.preventDefault()
        const path = useIde.getState().activePath
        if (path) useIde.getState().closeTab(path)
      } else if (event.key === 'Escape') {
        const state = useIde.getState()
        if (state.projectPrompt) state.cancelProjectName()
        else if (state.leavePrompt) state.answerLeave('cancel')
        else if (state.review) state.review.resolve(false)
        else if (state.pendingPs) state.pendingPs.resolve(false)
        else if (state.palette) state.setPalette(null)
        else if (state.settingsOpen) state.setSettingsOpen(false)
        else if (state.diff) state.clearDiff()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  return (
    <div className="shell">
      <TitleBar />
      <div className="work">
        {sidebarOpen && fitted.sidebar > 0 && <Sidebar width={fitted.sidebar} />}
        {sidebarOpen && fitted.sidebar > 0 && <ColumnDrag origin={fitted.sidebar} side="left" />}
        <div className="stage">
          <EditorPane />
          {terminalOpen && <RowDrag origin={terminalHeight} />}
          {terminalOpen && <TerminalPane height={terminalHeight} />}
        </div>
        {agentOpen && fitted.agent > 0 && <ColumnDrag origin={fitted.agent} side="right" />}
        {agentOpen && fitted.agent > 0 && <AgentPanel width={fitted.agent} />}
      </div>
      <StatusBar />
      {palette && <CommandPalette />}
      {settingsOpen && <SettingsDialog />}
      <WorkspaceDialogs />
    </div>
  )
}

function ColumnDrag({ origin, side }: { origin: number; side: 'left' | 'right' }) {
  return (
    <div
      className="drag-x"
      onPointerDown={(event) => {
        event.preventDefault()
        const start = event.clientX
        const move = (ev: PointerEvent) => {
          const delta = ev.clientX - start
          if (side === 'left') useIde.getState().resizeSidebar(origin + delta)
          else useIde.getState().resizeAgent(origin - delta)
        }
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          useIde.getState().commitLayout()
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }}
    />
  )
}

function RowDrag({ origin }: { origin: number }) {
  return (
    <div
      className="drag-y"
      onPointerDown={(event) => {
        event.preventDefault()
        const start = event.clientY
        const move = (ev: PointerEvent) => useIde.getState().resizeTerminal(origin - (ev.clientY - start))
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          useIde.getState().commitLayout()
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }}
    />
  )
}
