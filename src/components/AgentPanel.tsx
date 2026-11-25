import { Loader2, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useShallow } from 'zustand/react/shallow'
import { budgetStartMessage, checkBudget } from '../agent/budget'
import { supportsVision } from '../agent/catalog'
import { isAllowedImageType, isImageDataUrl, MAX_IMAGE_BYTES, MAX_IMAGES, turnToSend } from '../agent/images'
import { wantsFrontend, type PromptMode } from '../agent/prompt'
import { emptyUsage } from '../agent/usage'
import { rankFuzzy } from '../lib/fuzzy'
import { useIde } from '../model/store'
import { currentWorkspace } from '../workspace/active'
import { dirtyPaths } from '../workspace/project'
import { PanelMeter } from './Meter'
import { RequestPreviewCard } from './RequestPreview'
import { composePreview } from './request-preview'
import { continueTurnVisible } from './continue-turn'
import { retryRequestVisible } from './retry-request'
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
  const model = useIde((state) => state.settings.model)
  const contextWindow = useIde((state) => state.settings.contextWindow)
  const maxRequests = useIde((state) => state.settings.maxRequests)
  const maxSessionTokens = useIde((state) => state.settings.maxSessionTokens)
  const vision = supportsVision(model)
  const selection = useIde((state) => state.selection)
  const activePath = useIde((state) => state.activePath)
  const verification = useIde((state) => state.verification)
  const buffers = useIde((state) => state.buffers)
  const sessionTokens = useIde((state) => {
    const usage = state.sessions.find((item) => item.id === state.activeSessionId)?.usage ?? emptyUsage
    return usage.promptTokens + usage.completionTokens
  })
  const focusToken = useIde((state) => state.agentFocus)
  const undoable = useIde((state) => state.undo.some((item) => item.sessionId === state.activeSessionId))
  const recoveryDraft = useIde((state) => state.recoveryDraft)
  const recoveryToken = recoveryDraft?.token ?? 0
  const session = sessions.find((item) => item.id === activeId) ?? sessions[0]
  const [text, setText] = useState('')
  const [frontend, setFrontend] = useState(false)
  const [mentions, setMentions] = useState<string[]>([])
  const [images, setImages] = useState<AttachedImage[]>([])
  const [at, setAt] = useState<{ query: string; index: number } | null>(null)
  const [slash, setSlash] = useState<{ query: string; index: number } | null>(null)
  const [slashDismissed, setSlashDismissed] = useState<string | null>(null)
  const [help, setHelp] = useState<number | null>(null)
  const [files, setFiles] = useState<string[]>([])
  const [previewOpen, setPreviewOpen] = useState(false)
  const [draftHeld, setDraftHeld] = useState(false)
  const [diskFiles, setDiskFiles] = useState<Record<string, string | null>>({})
  const box = useRef<HTMLTextAreaElement>(null)
  const imageInput = useRef<HTMLInputElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const pendingCaret = useRef<number | null>(null)
  const [caretTick, setCaretTick] = useState(0)

  useEffect(() => {
    box.current?.focus()
  }, [focusToken])

  useEffect(() => {
    const draft = useIde.getState().recoveryDraft
    if (!draft || draft.token !== recoveryToken) return
    const current = box.current?.value ?? ''
    if (!current.trim() || current === draft.text) {
      if (!current.trim()) setText(draft.text)
      setDraftHeld(false)
      return
    }
    setDraftHeld(true)
  }, [recoveryToken])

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
  const mentionKey = mentions.join('\n')
  const mentionContents = useIde(useShallow((state) => mentions.map((path) => state.buffers[path]?.content)))
  const mentionsPending = mentions.some((path, index) => mentionContents[index] === undefined && !Object.prototype.hasOwnProperty.call(diskFiles, path))
  const composed = useMemo(() => {
    const files = mentions.flatMap((path, index) => {
      const buffered = mentionContents[index]
      if (buffered !== undefined) return [{ path, content: buffered }]
      if (Object.prototype.hasOwnProperty.call(diskFiles, path)) return [{ path, content: diskFiles[path] ?? null }]
      return []
    })
    return composePreview({
      transcript: session?.transcript ?? [],
      draft: text,
      images: images.map((item) => item.url),
      model,
      contextWindow,
      frontend,
      selection,
      activePath,
      mentions: files,
      verification,
      maxRequests,
      maxSessionTokens,
      requestsSent: 0,
      sessionTokens,
      unsavedPaths: dirtyPaths(buffers),
    })
  }, [activePath, buffers, contextWindow, diskFiles, frontend, images, maxRequests, maxSessionTokens, mentionContents, mentions, model, selection, session?.transcript, sessionTokens, text, verification])
  const limits = { maxRequests, maxSessionTokens }
  const nextPromptTokens = composed.kind === 'ready' ? composed.preview.estimatedTokens : 0
  const budgetDecision = checkBudget({ ...limits, requestsSent: 0, sessionTokens, nextPromptTokens })
  const blockText = budgetDecision.ok ? '' : budgetStartMessage(budgetDecision, limits, sessionTokens, nextPromptTokens)

  useEffect(() => {
    const paths = mentionKey ? mentionKey.split('\n') : []
    const needed = paths.filter((path) => useIde.getState().buffers[path] == null)
    if (needed.length === 0) return
    let cancel = false
    void (async () => {
      const next: Record<string, string | null> = {}
      for (const path of needed) {
        try {
          next[path] = await currentWorkspace().read(path)
        } catch {
          next[path] = null
        }
      }
      if (!cancel) setDiskFiles((current) => ({ ...current, ...next }))
    })()
    return () => {
      cancel = true
    }
  }, [mentionKey])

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

  async function deliver(raw: string, mode: PromptMode | undefined) {
    const plan = turnToSend(raw, images.length, supportsVision(useIde.getState().settings.model))
    if (!plan.ok) {
      if (plan.reason === 'no-vision') useIde.getState().setStatus('这个模型不看图片。换到 DeepSeek V4.1 Flash，或先拿掉图片。')
      return
    }
    const urls = plan.images ? images.map((item) => item.url) : undefined
    const started = await useIde.getState().send(plan.text, mentions, mode, urls)
    if (!started) return
    setText('')
    setMentions([])
    setImages([])
    setHelp(null)
  }

  async function addImages(files: readonly File[]) {
    if (!supportsVision(useIde.getState().settings.model)) return
    const room = MAX_IMAGES - images.length
    if (room <= 0) {
      useIde.getState().setStatus('一次最多 4 张图片')
      return
    }
    const next: AttachedImage[] = []
    let skipped = files.length > room
    for (const file of files.slice(0, room)) {
      if (!isAllowedImageType(file.type) || file.size <= 0 || file.size > MAX_IMAGE_BYTES) {
        skipped = true
        continue
      }
      const url = await readDataUrl(file)
      if (!isImageDataUrl(url)) {
        skipped = true
        continue
      }
      next.push({ id: crypto.randomUUID(), name: file.name || '图片', url })
    }
    if (next.length) setImages((current) => [...current, ...next].slice(0, MAX_IMAGES))
    if (skipped) useIde.getState().setStatus('有的图片没附上。只要 png、jpeg、gif、webp，每张不超过 4MB，一次最多 4 张。')
  }

  return (
    <aside className="agent" style={{ width }}>
      <div className="agent-head">
        <strong>AGENT</strong>
        <select className="session-select" value={session?.id ?? ''} onChange={(event) => useIde.getState().selectSession(event.target.value)} aria-label="对话">
          {sessions.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
        <span className="spacer" />
        {undoable && !running && (
          <Button size="sm" variant="ghost" title="把这一轮的对话、用量和 Agent 改过的文件回到发送前。没保存的编辑器内容会留着。" onClick={() => void useIde.getState().undoAgent()}>恢复</Button>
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
        {session?.messages.map((message, index) => (
          <article key={message.id} className={`bubble ${message.role}`}>
            {message.role === 'user' ? (
              <>
                <p>{message.content}</p>
                {message.images ? <span className="chip">图片 {message.images}</span> : null}
              </>
            ) : <div className="md"><Markdown text={message.content || (running ? '…' : '')} /></div>}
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
            {session && retryRequestVisible(running, session.messages, index) && (
              <button
                type="button"
                className="text-btn retry-request"
                title="只重发没成功的那次请求。已经跑完的工具不会再执行。"
                onClick={() => void useIde.getState().retryRequest()}
              >
                重试请求
              </button>
            )}
            {session && continueTurnVisible(running, session.messages, index) && (
              <button
                type="button"
                className="text-btn continue-turn"
                title="接着做这一轮，不新开一句。已经跑完的工具不会再执行。"
                onClick={() => void useIde.getState().continueTurn()}
              >
                继续
              </button>
            )}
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
            if (!plan.rest && images.length === 0) {
              setText('')
              return
            }
            deliver(plan.rest, 'frontend')
            return
          }
          const mode = plan.readonly ? 'readonly' : frontend ? 'frontend' : undefined
          deliver(plan.text, mode)
        }}
      >
        {recoveryDraft && draftHeld && (
          <div className="chips">
            <span className="chip">
              上一句还在，没有覆盖输入框
              <button type="button" className="text-btn" onClick={() => { setText(recoveryDraft.text); useIde.getState().clearRecoveryDraft() }}>放回</button>
              <button type="button" aria-label="留下输入框里的文字" onClick={() => useIde.getState().clearRecoveryDraft()}><X size={11} /></button>
            </span>
          </div>
        )}
        {(mentions.length > 0 || selection || images.length > 0) && (
          <div className="chips">
            {selection?.text && <span className="chip">{selection.path}:{selection.startLine}</span>}
            {mentions.map((path) => (
              <span key={path} className="chip">{path}<button type="button" aria-label="移除" onClick={() => setMentions((current) => current.filter((item) => item !== path))}><X size={11} /></button></span>
            ))}
            {images.map((image) => (
              <span key={image.id} className="chip">{image.name}<button type="button" aria-label="移除图片" onClick={() => setImages((current) => current.filter((item) => item.id !== image.id))}><X size={11} /></button></span>
            ))}
          </div>
        )}
        {previewOpen && (
          composed.kind === 'ready'
            ? <RequestPreviewCard preview={composed.preview} extra={mentionsPending ? '引用的文件还在读，估计会变。' : undefined} />
            : (
              <div className="request-preview" aria-label="即将发送">
                <p>
                  {composed.kind === 'local'
                    ? '这条只在本地执行，不会发给模型。'
                    : composed.kind === 'no-vision'
                      ? '这个模型不看图片。换到 DeepSeek V4.1 Flash，或先拿掉图片。'
                      : '写一条消息后，这里显示裁剪后的请求。数字是估计。'}
                </p>
              </div>
            )
        )}
        {blockText && <p className="compose-block">{blockText}</p>}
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
          onPaste={(event) => {
            if (!supportsVision(useIde.getState().settings.model)) return
            const files = imageFiles(event.clipboardData)
            if (files.length === 0) return
            event.preventDefault()
            void addImages(files)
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
          {vision && (
            <>
              <input
                ref={imageInput}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                multiple
                hidden
                aria-hidden
                onChange={(event) => {
                  const files = [...(event.target.files ?? [])]
                  event.target.value = ''
                  if (files.length) void addImages(files)
                }}
              />
              <button type="button" className="mode-toggle" title="附上图片。DeepSeek V4.1 Flash 会在请求里看到这些图。" onClick={() => imageInput.current?.click()}>
                图片
              </button>
            </>
          )}
          <button
            type="button"
            className={previewOpen ? 'mode-toggle on' : 'mode-toggle'}
            aria-pressed={previewOpen}
            title="预览下一次请求裁剪后的内容。不会发送，也不会改未保存的文件。"
            onClick={() => setPreviewOpen((open) => !open)}
          >
            即将发送
          </button>
          <span className="compose-hint">{vision ? '/ 命令 · @ 引用 · 图片 · Ctrl+Enter' : '/ 命令 · @ 引用 · Ctrl+Enter'}</span>
          <span className="spacer" />
          {running ? (
            <Button size="sm" variant="outline" onClick={() => useIde.getState().stop()}><Loader2 size={13} className="spin" />停止</Button>
          ) : (
            <Button type="submit" size="sm" disabled={!text.trim() && images.length === 0}>发送</Button>
          )}
        </div>
      </form>
    </aside>
  )
}

type AttachedImage = { id: string; name: string; url: string }

function imageFiles(data: DataTransfer): File[] {
  const fromFiles = [...data.files].filter((file) => isAllowedImageType(file.type))
  if (fromFiles.length > 0) return fromFiles
  const found: File[] = []
  for (const item of data.items) {
    if (item.kind !== 'file' || !isAllowedImageType(item.type)) continue
    const file = item.getAsFile()
    if (file) found.push(file)
  }
  return found
}

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => resolve('')
    reader.readAsDataURL(file)
  })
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
