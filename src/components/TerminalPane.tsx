import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { useEffect, useRef } from 'react'
import '@xterm/xterm/css/xterm.css'
import { completeLine } from '../ax/complete'
import { runAx } from '../ax/run'
import { useIde, workspaceIo } from '../model/store'
import { subscribeTerminal } from '../terminal/bus'
import { colorize, toTerm } from '../terminal/color'
import { closePty, createPtyHandle, openPty } from '../terminal/pty-session'
import { createRepl, feedRepl, promptOf, type ReplState } from '../terminal/repl'
import { currentWorkspace } from '../workspace/active'
import { isDesktop, listenPty, ptyKill, ptyResize, ptyStart, ptyWrite } from '../workspace/desktop'
import { workspaceTitle } from '../workspace/project'
import { Button } from './ui/button'

export function TerminalPane({ height }: { height: number }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const replRef = useRef<ReplState>(createRepl(''))
  const chain = useRef(Promise.resolve())
  const mode = useIde((state) => state.terminalMode)
  const focusToken = useIde((state) => state.terminalFocus)
  const pending = useIde((state) => state.pendingPs)
  const label = useIde((state) => workspaceTitle(state.settings))
  const workspaceEpoch = useIde((state) => state.workspaceEpoch)
  const modeRef = useRef(mode)
  useEffect(() => {
    modeRef.current = mode
  }, [mode])

  useEffect(() => {
    const node = hostRef.current
    if (!node) return
    // A different folder means the old Ax working directory (and half-typed line) no longer applies.
    replRef.current = createRepl('')
    const term = new Terminal({
      fontFamily: '"Cascadia Code", "JetBrains Mono", monospace',
      fontSize: 13,
      lineHeight: 1.45,
      cursorBlink: true,
      theme: {
        background: '#080808',
        foreground: '#e8e8e8',
        cursor: '#ffffff',
        selectionBackground: '#ffffff33',
        black: '#080808',
        green: '#d0d0d0',
        brightGreen: '#ffffff',
        red: '#a3a3a3',
        yellow: '#bdbdbd',
        cyan: '#cfcfcf',
        brightBlack: '#6a6a6a',
      },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(node)
    fit.fit()
    termRef.current = term
    const writePrompt = () => {
      const state = replRef.current
      term.write(promptOf(state.cwd, state.mode))
    }
    term.writeln(`\x1b[92mAx\x1b[0m  ${label ?? 'lumen'}   \x1b[90mhelp 看语法 · ps 进入 PowerShell\x1b[0m`)
    writePrompt()
    const observer = new ResizeObserver(() => {
      fit.fit()
      if (modeRef.current === 'ps') void ptyResize(term.cols, term.rows).catch(() => undefined)
    })
    observer.observe(node)
    const paint = () => {
      term.write(`\r\x1b[K${promptOf(replRef.current.cwd, replRef.current.mode)}${replRef.current.line}`)
    }
    const runScript = async (script: string) => {
      if (script.trim() === 'ps' || script.trim() === 'powershell') {
        useIde.getState().setTerminalMode('ps')
        return
      }
      const controller = new AbortController()
      const result = await runAx(script, workspaceIo(controller.signal), replRef.current.cwd, controller.signal)
      replRef.current = { ...replRef.current, cwd: result.cwd }
      if (result.output) term.write(`${toTerm(colorize(result.output))}\r\n`)
      if (modeRef.current === 'ax') writePrompt()
    }
    const disposable = term.onData((data) => {
      if (modeRef.current === 'ps') {
        void ptyWrite(data)
        return
      }
      const step = feedRepl(replRef.current, data)
      replRef.current = step.state
      for (const effect of step.effects) {
        if (effect.type === 'write') term.write(effect.text)
        if (effect.type === 'setline') paint()
        if (effect.type === 'prompt') term.write(promptOf(replRef.current.cwd, replRef.current.mode))
        if (effect.type === 'run') chain.current = chain.current.then(() => runScript(effect.script))
        if (effect.type === 'complete') {
          chain.current = chain.current.then(async () => {
            const files = await currentWorkspace().listAll().catch(() => [])
            const done = completeLine(effect.line, files.map((file) => file.path))
            replRef.current = { ...replRef.current, line: done.line }
            if (done.matches.length > 1 && done.line === effect.line) {
              term.write(`\r\n${done.matches.join('  ')}\r\n`)
              term.write(promptOf(replRef.current.cwd, 'ready') + done.line)
            } else paint()
          })
        }
      }
    })
    const unsubscribe = subscribeTerminal((text) => {
      if (modeRef.current !== 'ax') return
      term.write(`\r\x1b[K${text}`)
      if (!text.endsWith('\r\n')) term.write('\r\n')
      term.write(promptOf(replRef.current.cwd, replRef.current.mode) + replRef.current.line)
    })
    return () => {
      unsubscribe()
      disposable.dispose()
      observer.disconnect()
      term.dispose()
      termRef.current = null
    }
  }, [workspaceEpoch, label])

  useEffect(() => {
    termRef.current?.focus()
  }, [focusToken])

  useEffect(() => {
    const term = termRef.current
    if (!term || mode !== 'ps' || !isDesktop()) return
    const handle = createPtyHandle()
    const cwd = currentWorkspace().root || '.'
    term.writeln('\r\n\x1b[33mPowerShell\x1b[0m  切回 Ax 会结束这个会话')
    void openPty(handle, {
      start: () => ptyStart(cwd, term.cols, term.rows),
      listen: () => listenPty((data) => term.write(data)),
      kill: () => ptyKill(),
    }).catch(() => {
      if (handle.alive) term.writeln('\r\n\x1b[90mPowerShell 没有启动\x1b[0m')
    })
    return () => {
      term.writeln('\r\n\x1b[92mAx\x1b[0m')
      term.write(promptOf(replRef.current.cwd, 'ready'))
      void closePty(handle, () => ptyKill())
    }
  }, [mode, workspaceEpoch])

  return (
    <section className="terminal" style={{ height }}>
      <div className="term-head">
        <button type="button" className={mode === 'ax' ? 'mode-btn on' : 'mode-btn'} onClick={() => useIde.getState().setTerminalMode('ax')}>Ax</button>
        <button type="button" className={mode === 'ps' ? 'mode-btn on' : 'mode-btn'} onClick={() => useIde.getState().setTerminalMode('ps')}>PowerShell</button>
        <span className="spacer" />
        <span className="term-note">{label}</span>
      </div>
      {pending && (
        <div className="ps-bar">
          <span>运行 PowerShell？ {pending.command}</span>
          <Button size="sm" onClick={() => pending.resolve(true)}>运行</Button>
          <Button size="sm" variant="outline" onClick={() => pending.resolve(false)}>跳过</Button>
        </div>
      )}
      <div ref={hostRef} className="term-host" />
    </section>
  )
}
