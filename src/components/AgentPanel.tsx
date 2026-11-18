import { Loader2, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { wantsFrontend } from '../agent/prompt'
import { draftToSend } from '../model/draft'
import { rankFuzzy } from '../lib/fuzzy'
import { useIde } from '../model/store'
import { currentWorkspace } from '../workspace/active'
import { PanelMeter } from './Meter'
import {
  applyCommand,
  composeAction,
  resolveSubmit,
  slashQuery,
  SLASH_COMMANDS,
  visibleSlash,
  type ComposeMenu,
  type SlashCommand,
} from './slash'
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
  const [slash, setSlash] = useState<{ query: string; index: number } | null>(null)
  const [slashDismissed, setSlashDismissed] = useState<string | null>(null)
  const [help, setHelp] = useState<number | null>(null)
  const [files, setFiles] = useState<string[]>([])
  const box = useRef<HTMLTextAreaElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const pendingCaret = useRef<number | null>(null)
  const [caretTick, setCaretTick] = useState(0)

  useEffect(() => {
    box.current?.focus()
  }, [focusToken])

  useLayoutEffect(() => {
    const caret = pendingCaret.current
    if (caret == null) return
    pendingCaret.current = null
    const el = box.current
    if (!el) return
    const atCaret = Math.max(0, Math.min(caret, el.value.length))
    el.focus()
    el.setSelectionRange(atCaret, atCaret)
  }, [caretTick])

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight })
  }, [session?.messages])

  const choices = useMemo(() => (at ? rankFuzzy(at.query, files, (item) => item).slice(0, 8) : []), [at, files])
  const slashChoices = useMemo(() => visibleSlash(slash?.query ?? null, slashDismissed), [slash?.query, slashDismissed])
  const visual = frontend || wantsFrontend(text)
  const mentionOpen = Boolean(at && choices.length > 0)
  const slashOpen = slashChoices.length > 0
  const helpOpen = help != null && !slashOpen
  const menu: ComposeMenu | null = slashOpen ? 'slash' : helpOpen ? 'help' : mentionOpen ? 'mention' : null
  const slashIndex = slashChoices.length ? Math.min(slash?.index ?? 0, slashChoices.length - 1) : 0
  const helpIndex = help == null ? 0 : Math.min(help, SLASH_COMMANDS.length - 1)

  async function openAt(query: string) {
    if (files.length === 0) {
      const listed = await currentWorkspace().listAll()
      setFiles(listed.map((item) => item.path))
    }
    setAt({ query, index: 0 })
  }

  function place(value: string, caret: number) {
    pendingCaret.current = caret
    setText(value)
    setCaretTick((tick) => tick + 1)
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

  function takeSlash(command: SlashCommand) {
    const caret = box.current?.selectionStart ?? text.length
    const applied = applyCommand(text, caret, command)
    setSlash(null)
    setSlashDismissed(null)
    if (applied.type === 'ui') setFrontend(true)
    if (applied.type === 'new') useIde.getState().newSession()
    setHelp(applied.type === 'help' ? 0 : null)
    place(applied.text, applied.caret)
  }

  function move(current: number, dir: 1 | -1, count: number) {
    if (count <= 0) return 0
    return (current + dir + count) % count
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
              <button key={prompt} type="button" className="prompt-chip" onClick={() => { setText(prompt); setAt(null); setSlash(null); setSlashDismissed(null); setHelp(null); box.current?.focus() }}>{prompt}</button>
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
          if (useIde.getState().running) return
          const plan = resolveSubmit(text)
          setAt(null)
          setSlash(null)
          setSlashDismissed(null)
          if (plan.type === 'help') {
            setText('')
            setHelp(0)
            box.current?.focus()
            return
          }
          if (plan.type === 'new') {
            useIde.getState().newSession()
            setHelp(null)
            setText(plan.rest)
            return
          }
          if (plan.type === 'ui') {
            setFrontend(true)
            setHelp(null)
            if (!plan.rest) {
              setText('')
              return
            }
            const draft = draftToSend(plan.rest, false)
            if (!draft.outgoing) return
            setText('')
            setMentions([])
            void useIde.getState().send(draft.outgoing, mentions, 'frontend')
            return
          }
          const draft = draftToSend(plan.text, false)
          if (!draft.outgoing) return
          setText(draft.next)
          setMentions([])
          setHelp(null)
          const mode = plan.readonly ? 'readonly' : frontend ? 'frontend' : undefined
          void useIde.getState().send(draft.outgoing, mentions, mode)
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
        {mentionOpen && at && (
          <div className="at-menu" role="listbox" aria-label="引用文件">
            {choices.map((path, index) => (
              <button type="button" role="option" aria-selected={index === at.index} key={path} className={index === at.index ? 'on' : ''} onMouseDown={(event) => { event.preventDefault(); insertMention(path) }}>{path}</button>
            ))}
          </div>
        )}
        {slashOpen && (
          <div className="at-menu" role="listbox" aria-label="斜杠命令">
            {slashChoices.map((command, index) => (
              <SlashRow key={command.id} command={command} on={index === slashIndex} onPick={() => takeSlash(command)} onHover={() => setSlash((current) => current ? { ...current, index } : current)} />
            ))}
          </div>
        )}
        {helpOpen && (
          <div className="at-menu" role="listbox" aria-label="斜杠命令帮助">
            {SLASH_COMMANDS.map((command, index) => (
              <SlashRow key={command.id} command={command} on={index === helpIndex} onPick={() => takeSlash(command)} onHover={() => setHelp(index)} />
            ))}
          </div>
        )}
        <textarea
          ref={box}
          aria-label="给 Agent 的指令"
          aria-expanded={menu != null}
          placeholder="让测试通过，或问这段代码在做什么"
          value={text}
          rows={3}
          onChange={(event) => {
            const value = event.target.value
            setText(value)
            const caret = event.target.selectionStart
            const mention = /(^|\s)@([^\s@]*)$/.exec(value.slice(0, caret))
            if (mention) {
              void openAt(mention[2] ?? '')
              setSlash(null)
              setHelp(null)
              return
            }
            setAt(null)
            const query = slashQuery(value, caret)
            setSlash((current) => {
              if (query == null) return null
              if (current && current.query === query) return current
              return { query, index: 0 }
            })
            setSlashDismissed((current) => (current != null && current === query ? current : null))
            if (query != null) setHelp(null)
          }}
          onKeyDown={(event) => {
            const action = composeAction({
              key: event.key,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
              shiftKey: event.shiftKey,
              isComposing: event.nativeEvent.isComposing,
            }, menu)
            if (action.type === 'noop') return
            event.preventDefault()
            if (action.type === 'send') {
              event.currentTarget.form?.requestSubmit()
              return
            }
            if (action.type === 'dismiss') {
              if (action.menu === 'slash') setSlashDismissed(slash?.query ?? '')
              else if (action.menu === 'help') setHelp(null)
              else setAt(null)
              return
            }
            if (action.type === 'move') {
              if (action.menu === 'mention' && at) setAt({ ...at, index: move(at.index, action.dir, choices.length) })
              else if (action.menu === 'slash') setSlash((current) => current ? { ...current, index: move(slashIndex, action.dir, slashChoices.length) } : current)
              else if (help != null) setHelp(move(helpIndex, action.dir, SLASH_COMMANDS.length))
              return
            }
            if (action.menu === 'mention') {
              const path = choices[at?.index ?? 0]
              if (path) insertMention(path)
            } else if (action.menu === 'slash') {
              const command = slashChoices[slashIndex]
              if (command) takeSlash(command)
            } else {
              const command = SLASH_COMMANDS[helpIndex]
              if (command) takeSlash(command)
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
          <span className="compose-hint">/ 命令 · @ 引用 · Ctrl+Enter</span>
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

function SlashRow({ command, on, onPick, onHover }: { command: SlashCommand; on: boolean; onPick: () => void; onHover: () => void }) {
  return (
    <button type="button" role="option" aria-selected={on} className={on ? 'on slash-row' : 'slash-row'} onMouseDown={(event) => { event.preventDefault(); onPick() }} onMouseEnter={onHover}>
      <span className="slash-token">/{command.name}</span>
      <span className="slash-hint">{command.hint}</span>
      <span className="slash-alias">{command.alias}</span>
    </button>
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
