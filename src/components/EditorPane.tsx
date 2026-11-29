import { diffLines } from 'diff'
import { X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { planInlineRewrite, settleInlineEdit } from '../agent/inline-rewrite'
import { editorSurface } from '../editor/surface'
import { ensureMonaco, monaco } from '../editor/setup'
import { selectionForMatch } from '../search/open'
import { languageOf } from '../lib/language'
import { useIde } from '../model/store'
import { snapshotUsage } from '../model/turn-recovery'
import { isDesktop } from '../workspace/desktop'
import { workspaceTitle } from '../workspace/project'
import type { DirEntry } from '../workspace/types'
import { isLocateAction, tabContextItems, type TabMenuId } from './editor-commands'
import { locatePath } from './file-locate'
import { Button } from './ui/button'

const emptyEntries: DirEntry[] = []

export function EditorPane() {
  const hostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const applying = useRef(false)
  const activePath = useIde((state) => state.activePath)
  const token = useIde((state) => state.externalToken)
  const wrap = useIde((state) => state.wrap)
  const inlineRequest = useIde((state) => state.inlineRequest)
  const tabs = useIde((state) => state.tabs)
  const buffers = useIde((state) => state.buffers)
  const review = useIde((state) => state.review)
  const diffView = useIde((state) => state.diff)
  const entries = useIde((state) => state.entries[''] ?? emptyEntries)
  const workspaceName = useIde((state) => workspaceTitle(state.settings))
  const layoutKey = useIde((state) => `${state.sidebarOpen}:${state.agentOpen}:${state.terminalOpen}:${state.sidebarWidth}:${state.agentWidth}:${state.terminalHeight}`)
  const bufferReady = useIde((state) => Boolean(state.activePath && state.buffers[state.activePath]))
  const pathRef = useRef(activePath)
  const seenPath = useRef<string | null>(null)
  const inlineAbort = useRef<AbortController | null>(null)
  useEffect(() => {
    pathRef.current = activePath
  }, [activePath])
  const [inline, setInline] = useState<{ top: number; left: number; value: string; busy: boolean } | null>(null)
  const [float, setFloat] = useState<{ top: number; left: number } | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; path: string } | null>(null)

  useEffect(() => {
    const close = () => setMenu(null)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [])

  useEffect(() => {
    ensureMonaco()
    const node = hostRef.current
    if (!node) return
    const editor = monaco.editor.create(node, {
      automaticLayout: true,
      fontFamily: '"Cascadia Code", "JetBrains Mono", monospace',
      fontSize: 13.5,
      lineHeight: 22,
      fontLigatures: true,
      padding: { top: 12, bottom: 12 },
      minimap: { enabled: true, scale: 1 },
      smoothScrolling: true,
      cursorBlinking: 'smooth',
      cursorSmoothCaretAnimation: 'on',
      renderLineHighlight: 'all',
      bracketPairColorization: { enabled: false },
      guides: { indentation: true, bracketPairs: false },
      stickyScroll: { enabled: true },
      scrollBeyondLastLine: false,
      tabSize: 2,
      wordWrap: 'off',
      theme: 'super-agent',
      unicodeHighlight: { ambiguousCharacters: false },
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
    })
    editorRef.current = editor
    editor.onDidChangeModelContent(() => {
      if (applying.current) return
      const path = pathRef.current
      const model = editor.getModel()
      if (!path || !model) return
      useIde.getState().onUserEdit(path, model.getValue())
    })
    editor.onDidChangeCursorPosition((event) => {
      useIde.getState().setCursor(event.position.lineNumber, event.position.column)
    })
    editor.onDidChangeCursorSelection((event) => {
      const model = editor.getModel()
      const path = pathRef.current
      if (!model || !path || event.selection.isEmpty()) {
        useIde.getState().setSelection(null)
        setFloat(null)
        return
      }
      useIde.getState().setSelection({
        path,
        startLine: event.selection.startLineNumber,
        endLine: event.selection.endLineNumber,
        text: model.getValueInRange(event.selection),
      })
      const pos = editor.getScrolledVisiblePosition(event.selection.getStartPosition())
      setFloat(pos ? { top: Math.max(8, pos.top - 30), left: pos.left } : null)
    })
    return () => editor.dispose()
  }, [])

  useEffect(() => {
    editorRef.current?.updateOptions({ wordWrap: wrap ? 'on' : 'off' })
  }, [wrap])

  useEffect(() => {
    editorRef.current?.layout()
  }, [layoutKey, activePath])

  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    if (!activePath) {
      editor.setModel(null)
      return
    }
    const buffer = useIde.getState().buffers[activePath]
    if (!buffer) return
    const uri = monaco.Uri.parse(`file:///${activePath}`)
    let model = monaco.editor.getModel(uri)
    const created = !model
    if (!model) model = monaco.editor.createModel(buffer.content, languageOf(activePath), uri)
    if (editor.getModel() !== model) editor.setModel(model)
    if (!created && model.getValue() !== buffer.content) {
      const previous = model.getValue()
      applying.current = true
      editor.executeEdits('super-agent', [{ range: model.getFullModelRange(), text: buffer.content }])
      applying.current = false
      flash(editor, previous, buffer.content)
    }
    if (seenPath.current !== activePath) {
      seenPath.current = activePath
      editor.focus()
    }
    editor.layout()
  }, [activePath, token, bufferReady])

  const reveal = useIde((state) => state.reveal)
  useEffect(() => {
    const editor = editorRef.current
    if (!editor || !reveal || reveal.path !== activePath) return
    const model = editor.getModel()
    if (!model) return
    const range = selectionForMatch(reveal, model.getLineCount(), (line) => model.getLineMaxColumn(line))
    editor.setSelection(new monaco.Selection(range.startLine, range.startColumn, range.endLine, range.endColumn))
    editor.revealLineInCenter(range.startLine)
    editor.focus()
  }, [reveal, activePath, bufferReady])

  useEffect(() => {
    if (!inlineRequest) return
    const editor = editorRef.current
    const model = editor?.getModel()
    const selection = editor?.getSelection()
    if (!editor || !model || !selection || selection.isEmpty()) {
      useIde.getState().setStatus('先选中一段代码')
      return
    }
    const pos = editor.getScrolledVisiblePosition(selection.getEndPosition())
    setInline({
      top: (pos?.top ?? 48) + (pos?.height ?? 18) + 6,
      left: Math.max(12, Math.min(pos?.left ?? 24, 320)),
      value: '',
      busy: false,
    })
    setFloat(null)
  }, [inlineRequest])

  function cancelInline() {
    inlineAbort.current?.abort()
    inlineAbort.current = null
    setInline(null)
  }

  async function submitInline() {
    const editor = editorRef.current
    const path = pathRef.current
    const model = editor?.getModel()
    const selection = editor?.getSelection()
    if (!editor || !path || !model || !selection || !inline?.value.trim()) return
    const selected = model.getValueInRange(selection)
    const instruction = inline.value.trim()
    const ide = useIde.getState()
    const counted = snapshotUsage(ide.sessions.find((item) => item.id === ide.activeSessionId)?.usage)
    // Same session total agent send uses. Checked before the box goes busy, so a block leaves the selection and the open prompt alone.
    const planned = planInlineRewrite({
      maxSessionTokens: ide.settings.maxSessionTokens,
      maxRequests: ide.settings.maxRequests,
      sessionTokens: counted.promptTokens + counted.completionTokens,
      file: path,
      selection: selected,
      instruction,
    })
    if (!planned.ok) {
      ide.setStatus(planned.status)
      return
    }
    setInline({ ...inline, busy: true })
    const controller = new AbortController()
    inlineAbort.current = controller
    try {
      const result = await planned.run(useIde.getState().settings, controller.signal)
      const settled = settleInlineEdit({ result, aborted: controller.signal.aborted })
      if (settled.charge) useIde.getState().recordUsage(settled.charge.usage, settled.charge.seconds, settled.charge.kind)
      if (!settled.apply) return
      let next = result.text
      if (!selected.endsWith('\n') && next.endsWith('\n')) next = next.replace(/\n$/, '')
      editor.executeEdits('inline', [{ range: selection, text: next }])
      useIde.getState().setStatus('已改写选区。Ctrl+S 保存')
      setInline(null)
    } catch (error) {
      const settled = settleInlineEdit({ error, aborted: controller.signal.aborted })
      if (settled.charge) useIde.getState().recordUsage(settled.charge.usage, settled.charge.seconds, settled.charge.kind)
      if (!settled.showFailure) return
      setInline((current) => (current ? { ...current, busy: false } : current))
      const reason = error instanceof Error ? error.message.slice(0, 120) : ''
      useIde.getState().setStatus(`改写失败：${reason || `检查 ${useIde.getState().settings.baseUrl}`}`)
    } finally {
      if (inlineAbort.current === controller) inlineAbort.current = null
    }
  }

  const overlay = review ?? diffView
  const surface = editorSurface(activePath, Boolean(overlay))
  return (
    <div className="editor-pane">
      {tabs.length > 0 && (
        <div className="tabs">
          {tabs.map((path) => {
            const buffer = buffers[path]
            const dirty = buffer ? buffer.content !== buffer.saved : false
            return (
              <div
                key={path}
                className={path === activePath ? 'tab on' : 'tab'}
                onContextMenu={(event) => {
                  event.preventDefault()
                  setMenu({ x: event.clientX, y: event.clientY, path })
                }}
              >
                <button type="button" className="tab-name" title={path} onClick={() => void useIde.getState().openPath(path)}>
                  {dirty && <i />}
                  {path.split('/').pop()}
                </button>
                <button type="button" className="x" aria-label={`关闭 ${path}`} onClick={() => useIde.getState().closeTab(path)}>
                  <X size={12} />
                </button>
              </div>
            )
          })}
        </div>
      )}
      {menu && tabs.includes(menu.path) && (
        <div className="menu" style={{ left: menu.x, top: menu.y }} onClick={(event) => event.stopPropagation()}>
          {tabContextItems(isDesktop()).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                const path = menu.path
                const id = item.id
                setMenu(null)
                if (id === 'reveal-sidebar') void useIde.getState().revealInSidebar(path)
                else if (isLocateAction(id)) void locatePath(id, path)
                else runTabMenu(id, path)
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
      <div className="editor-stage">
      <div ref={hostRef} className={surface === 'editor' ? 'editor-host' : 'editor-host is-hidden'} />
      {surface === 'welcome' && (
        <div className="start">
          <p className="eyebrow">{workspaceName}</p>
          <h1>代码留在这里。</h1>
          <p>编辑器、Ax 终端和 Agent 在同一个窗口。终端里的 Ax 不消耗模型；Agent 决定跑哪一段，改完可以看差异，也可以撤销。</p>
          <div className="start-actions">
            <button type="button" className="primary" onClick={() => void useIde.getState().newProject()}>新建项目</button>
            <button type="button" onClick={() => void useIde.getState().openFolder()}>打开文件夹</button>
          </div>
          <div className="keys">
            <b>Ctrl+P</b><span>打开文件</span>
            <b>Ctrl+Shift+F</b><span>在文件中查找</span>
            <b>Ctrl+K</b><span>改写选中的代码</span>
            <b>Ctrl+L</b><span>交给 Agent</span>
            <b>Ctrl+`</b><span>终端</span>
          </div>
          <div className="start-files">
            {entries.filter((entry) => entry.kind === 'file').map((entry) => (
              <button key={entry.path} type="button" onClick={() => void useIde.getState().openPath(entry.path)}>{entry.path}</button>
            ))}
            {entries.some((entry) => entry.path === 'src') && (
              <button type="button" onClick={() => void useIde.getState().openPath('src/duration.js')}>src/duration.js</button>
            )}
          </div>
        </div>
      )}
      {surface === 'diff' && overlay && (
        <DiffView
          path={overlay.path}
          before={overlay.before}
          after={overlay.after}
          onAccept={review ? () => review.resolve(true) : undefined}
          onReject={review ? () => review.resolve(false) : () => useIde.getState().clearDiff()}
        />
      )}
      </div>
      {inline && (
        <form
          className="inline"
          style={{ top: inline.top, left: inline.left }}
          onSubmit={(event) => {
            event.preventDefault()
            void submitInline()
          }}
        >
          <input
            autoFocus
            placeholder="让这段代码…"
            value={inline.value}
            disabled={inline.busy}
            onChange={(event) => setInline({ ...inline, value: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Escape') cancelInline()
            }}
          />
          {inline.busy ? (
            <Button type="button" size="sm" variant="outline" onClick={cancelInline}>取消</Button>
          ) : (
            <Button type="submit" size="sm">改写</Button>
          )}
        </form>
      )}
      {float && !inline && (
        <button
          type="button"
          className="sel-float"
          style={{ top: float.top, left: float.left }}
          onClick={() => useIde.getState().focusAgent()}
        >
          发给 Agent
        </button>
      )}
    </div>
  )
}

function runTabMenu(id: TabMenuId, path: string) {
  const ide = useIde.getState()
  if (id === 'close') void ide.closeTab(path)
  else if (id === 'close-others') void ide.closeOtherTabs(path)
  else if (id === 'close-saved') void ide.closeSavedTabs()
  else void ide.closeAllTabs()
}

function DiffView({ path, before, after, onAccept, onReject }: { path: string; before: string; after: string; onAccept?: () => void; onReject: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    ensureMonaco()
    const node = ref.current
    if (!node) return
    const diffEditor = monaco.editor.createDiffEditor(node, {
      readOnly: true,
      renderSideBySide: true,
      theme: 'super-agent',
      automaticLayout: true,
      fontFamily: '"Cascadia Code", "JetBrains Mono", monospace',
      fontSize: 13,
    })
    const original = monaco.editor.createModel(before, languageOf(path))
    const modified = monaco.editor.createModel(after, languageOf(path))
    diffEditor.setModel({ original, modified })
    return () => {
      diffEditor.dispose()
      original.dispose()
      modified.dispose()
    }
  }, [path, before, after])
  return (
    <div className="diff-wrap">
      <div className="diff-bar">
        <span>{path}</span>
        <div className="diff-actions">
          {onAccept && <Button size="sm" onClick={onAccept}>接受</Button>}
          <Button size="sm" variant="outline" onClick={onReject}>{onAccept ? '放弃' : '关闭'}</Button>
        </div>
      </div>
      <div ref={ref} className="diff-host" />
    </div>
  )
}

function flash(editor: monaco.editor.IStandaloneCodeEditor, previous: string, next: string) {
  const model = editor.getModel()
  if (!model) return
  let line = 1
  const ranges: monaco.Range[] = []
  for (const part of diffLines(previous, next)) {
    const count = part.count ?? part.value.split('\n').length - (part.value.endsWith('\n') ? 1 : 0)
    if (part.added) ranges.push(new monaco.Range(line, 1, line + Math.max(count, 1) - 1, 1))
    if (!part.removed) line += Math.max(count, part.value ? 1 : 0)
  }
  if (ranges.length === 0) return
  const decorations = editor.createDecorationsCollection(ranges.map((range) => ({ range, options: { isWholeLine: true, className: 'line-flash' } })))
  window.setTimeout(() => decorations.clear(), 2200)
}
