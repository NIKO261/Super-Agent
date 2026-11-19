import { useEffect, useState } from 'react'
import { AgentPanel } from './components/AgentPanel'
import { CommandPalette } from './components/CommandPalette'
import { FindPanel } from './components/FindPanel'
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
import { matchShortcut } from './window/keys'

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
      const shortcut = matchShortcut(event)
      if (!shortcut) return
      if (shortcut.id === 'escape') {
        const state = useIde.getState()
        if (state.diskPrompt) state.answerDisk('stay')
        else if (state.projectPrompt) state.cancelProjectName()
        else if (state.leavePrompt) state.answerLeave('cancel')
        else if (state.review) state.review.resolve(false)
        else if (state.pendingPs) state.pendingPs.resolve(false)
        else if (state.palette) state.setPalette(null)
        else if (state.settingsOpen) state.setSettingsOpen(false)
        else if (state.diff) state.clearDiff()
        return
      }
      event.preventDefault()
      if (shortcut.stop) event.stopPropagation()
      const ide = useIde.getState()
      if (shortcut.id === 'save') void ide.save()
      else if (shortcut.id === 'save-all') void ide.saveAll()
      else if (shortcut.id === 'command-palette') ide.setPalette('command')
      else if (shortcut.id === 'files') ide.setPalette('files')
      else if (shortcut.id === 'find') ide.setPalette('find')
      else if (shortcut.id === 'agent') ide.focusAgent()
      else if (shortcut.id === 'sidebar') ide.toggleSidebar()
      else if (shortcut.id === 'agent-panel') ide.toggleAgent()
      else if (shortcut.id === 'terminal') ide.toggleTerminal()
      else if (shortcut.id === 'inline') ide.askInline()
      else if (shortcut.id === 'close-tab') {
        const path = ide.activePath
        if (path) void ide.closeTab(path)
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
      {(palette === 'command' || palette === 'files') && <CommandPalette />}
      {palette === 'find' && <FindPanel />}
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
