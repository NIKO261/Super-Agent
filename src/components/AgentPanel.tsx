import { Loader2, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { wantsFrontend } from '../agent/prompt'
import { draftToSend } from '../model/draft'
import { rankFuzzy } from '../lib/fuzzy'
import { useIde } from '../model/store'
import { currentWorkspace } from '../workspace/active'
import { PanelMeter } from './Meter'
import { Button } from './ui/button'

const STARTERS = [
  '修好 duration 的测试，只改 src/duration.js',
  '列出项目文件，不要修改',
  '做一个时长换算的小页面',
]

export function AgentPanel({ width }: { width: number }) {
  const sessions = useIde((state) => state.sessions)
  const activeId = useIde((state) => state.activeSessionId)
  const running = useIde((state) => state.running)
  const selection = useIde((state) => state.selection)
  const focusToken = useIde((state) => state.agentFocus)
  const undoable = useIde((state) => state.undo.length)
  const session = sessions.find((item) => item.id === activeId) ?? sessions[0]
  const [text, setText] = useState('')
  const [frontend, setFrontend] = useState(false)
  const [mentions, setMentions] = useState<string[]>([])
  const [at, setAt] = useState<{ query: string; index: number } | null>(null)
  const [files, setFiles] = useState<string[]>([])
  const box = useRef<HTMLTextAreaElement>(null)
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    box.current?.focus()
  }, [focusToken])

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight })
  }, [session?.messages])

  const choices = useMemo(() => (at ? rankFuzzy(at.query, files, (item) => item).slice(0, 8) : []), [at, files])
  const visual = frontend || wantsFrontend(text)

  async function openAt(query: string) {
    if (files.length === 0) {
      const listed = await currentWorkspace().listAll()
      setFiles(listed.map((item) => item.path))
    }
    setAt({ query, index: 0 })
  }

  function insertMention(path: string) {
    const caret = box.current?.selectionStart ?? text.length
    const upto = text.slice(0, caret)
    const next = upto.replace(/(^|\s)@[^\s@]*$/, `$1`) + text.slice(caret)
    setText(next)
    setMentions((current) => (current.includes(path) ? current : [...current, path].slice(-6)))
    setAt(null)
    box.current?.focus()
  }

  return (
    <aside className="agent" style={{ width }}>
      <div className="agent-head">
        <strong>AGENT</strong>
        <select className="session-select" value={session?.id ?? ''} onChange={(event) => useIde.getState().selectSession(event.target.value)} aria-label="对话">
          {sessions.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
        <span className="spacer" />
        {undoable > 0 && !running && (
          <Button size="sm" variant="ghost" title="撤销 Agent 的上一轮修改" onClick={() => void useIde.getState().undoAgent()}>撤销</Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => useIde.getState().newSession()}>新对话</Button>
        {session && sessions.length > 1 && (
          <button type="button" className="icon-btn" aria-label="删除对话" onClick={() => useIde.getState().deleteSession(session.id)}>
            <X size={14} />
          </button>
        )}
      </div>
      <PanelMeter />
      <div className="agent-body" ref={scroller}>
        {session && session.messages.length === 0 && (
          <div className="prompts">
            <h2>把任务交给 Agent</h2>
            <p>它只用 Ax 读和改工作区，改完会自己核对。选区和当前文件会附上，整个仓库不会。</p>
            {STARTERS.map((prompt) => (
              <button key={prompt} type="button" className="prompt-chip" onClick={() => { setText(prompt); box.current?.focus() }}>{prompt}</button>
            ))}
          </div>
        )}
        {session?.messages.map((message) => (
          <article key={message.id} className={`bubble ${message.role}`}>
            {message.role === 'user' ? <p>{message.content}</p> : <div className="md"><Markdown text={message.content || (running ? '…' : '')} /></div>}
            {message.tools?.map((tool) => (
              <div key={tool.id} className="tool">
                <header>
                  <i className={`dot ${tool.status}`} />
                  <b>ax</b>
                  <span>{tool.status === 'running' ? '运行中' : `${tool.output.length}c`}</span>
                  <span className="spacer" />
                  {tool.status === 'ok' && <button type="button" className="text-btn" onClick={() => navigator.clipboard.writeText(tool.script)}>复制</button>}
                </header>
                <pre>{tool.script}</pre>
                {tool.output && <pre>{tool.output}</pre>}
                {tool.edits?.some((edit) => !edit.movedFrom) && (
                  <div className="tool-edits">
                    {tool.edits.filter((edit) => !edit.movedFrom).slice(0, 6).map((edit) => (
                      <button key={edit.path} type="button" className="text-btn" onClick={() => useIde.getState().showDiff(edit)}>
                        {edit.deleted ? '已删除' : edit.created ? '新建' : '差异'} {edit.path.split('/').pop()}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </article>
        ))}
      </div>
      <form
        className="agent-compose"
        onSubmit={(event) => {
          event.preventDefault()
          const draft = draftToSend(text, useIde.getState().running)
          if (!draft.outgoing) return
          setText(draft.next)
          setMentions([])
          setAt(null)
          void useIde.getState().send(draft.outgoing, mentions, frontend ? 'frontend' : undefined)
        }}
      >
        {(mentions.length > 0 || selection) && (
          <div className="chips">
            {selection?.text && <span className="chip">{selection.path}:{selection.startLine}</span>}
            {mentions.map((path) => (
              <span key={path} className="chip">{path}<button type="button" aria-label="移除" onClick={() => setMentions((current) => current.filter((item) => item !== path))}><X size={11} /></button></span>
            ))}
          </div>
        )}
        {at && choices.length > 0 && (
          <div className="at-menu">
            {choices.map((path, index) => (
              <button type="button" key={path} className={index === at.index ? 'on' : ''} onMouseDown={(event) => { event.preventDefault(); insertMention(path) }}>{path}</button>
            ))}
          </div>
        )}
        <textarea
          ref={box}
          aria-label="给 Agent 的指令"
          placeholder="让测试通过，或问这段代码在做什么"
          value={text}
          rows={3}
          onChange={(event) => {
            const value = event.target.value
            setText(value)
            const caret = event.target.selectionStart
            const match = /(^|\s)@([^\s@]*)$/.exec(value.slice(0, caret))
            if (match) void openAt(match[2] ?? '')
            else setAt(null)
          }}
          onKeyDown={(event) => {
            if (at && choices.length > 0 && event.key === 'ArrowDown') {
              event.preventDefault()
              setAt({ ...at, index: (at.index + 1) % choices.length })
            } else if (at && choices.length > 0 && event.key === 'ArrowUp') {
              event.preventDefault()
              setAt({ ...at, index: (at.index - 1 + choices.length) % choices.length })
            } else if (at && choices.length > 0 && event.key === 'Enter' && !event.ctrlKey) {
              event.preventDefault()
              const path = choices[at.index]
              if (path) insertMention(path)
            } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
              event.preventDefault()
              event.currentTarget.form?.requestSubmit()
            }
          }}
        />
        <div className="compose-bar">
          <button
            type="button"
            className={frontend ? 'mode-toggle on' : visual ? 'mode-toggle auto' : 'mode-toggle'}
            aria-pressed={frontend}
            title={frontend ? '界面模式已打开。再点一次，只在消息看起来像页面时才用。' : visual ? '这条会按界面规则来做。点一下可以固定打开。' : '界面模式：按字体、间距、对比度、响应式和可访问性来做页面'}
            onClick={() => setFrontend((value) => !value)}
          >
            界面
          </button>
          <span className="compose-hint">@ 引用 · Ctrl+Enter</span>
          <span className="spacer" />
          {running ? (
            <Button size="sm" variant="outline" onClick={() => useIde.getState().stop()}><Loader2 size={13} className="spin" />停止</Button>
          ) : (
            <Button type="submit" size="sm" disabled={!text.trim()}>发送</Button>
          )}
        </div>
      </form>
    </aside>
  )
}

function Markdown({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
        pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
        code: ({ className, children }) => {
          const value = String(children).replace(/\n$/, '')
          if (className || value.includes('\n')) return <code className={className}>{children}</code>
          return <code className="inline-code">{value}</code>
        },
      }}
    >
      {text}
    </ReactMarkdown>
  )
}

function CodeBlock({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  return (
    <pre className="md-code">
      <div ref={ref}>{children}</div>
      <button
        type="button"
        onClick={() => {
          const value = ref.current?.innerText ?? ''
          if (value) void navigator.clipboard.writeText(value)
        }}
      >
        复制
      </button>
    </pre>
  )
}
