import { useState } from 'react'
import { listModels, ModelError } from '../agent/openai'
import { formatTokens, suggestContext, type RemoteModel } from '../agent/usage'
import { useIde } from '../model/store'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'

const PRESETS = [
  { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b', contextWindow: 32768 },
  { name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', model: 'local-model', contextWindow: 32768 },
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1', contextWindow: 1_047_576 },
  { name: 'Command Code', baseUrl: 'https://api.commandcode.ai/provider/v1', model: 'deepseek/deepseek-v4-flash', contextWindow: 1_000_000 },
  { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'qwen/qwen-2.5-coder-32b-instruct', contextWindow: 32768 },
]

const WINDOWS = [8192, 16384, 32768, 131072, 200000, 1_000_000]

export function SettingsDialog() {
  const settings = useIde((state) => state.settings)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [models, setModels] = useState<RemoteModel[]>([])
  const [filter, setFilter] = useState('')
  const [windowDraft, setWindowDraft] = useState<string | null>(null)
  const windowText = windowDraft ?? String(settings.contextWindow ?? 32768)

  async function pull() {
    setBusy(true)
    setNote('')
    try {
      const listed = await listModels(settings, AbortSignal.timeout(8000))
      setModels(listed)
      setNote(listed.length ? `拉到 ${listed.length} 个模型` : '接口通了，但没有列出模型。')
    } catch (error) {
      setModels([])
      const message = error instanceof Error ? error.message : ''
      setNote(error instanceof ModelError && error.network ? '连不上这个地址' : message.slice(0, 180) || '没有连通')
    } finally {
      setBusy(false)
    }
  }

  function pick(model: RemoteModel) {
    const contextWindow = model.contextWindow ?? suggestContext(model.id)
    useIde.getState().updateSettings({ model: model.id, ...(contextWindow ? { contextWindow } : {}) })
  }

  function commitWindow() {
    const value = Number(windowText)
    setWindowDraft(null)
    if (!Number.isFinite(value)) return
    useIde.getState().updateSettings({ contextWindow: Math.min(2_000_000, Math.max(1024, Math.round(value))) })
  }

  const shown = models.filter((model) => model.id.toLowerCase().includes(filter.trim().toLowerCase()))

  return (
    <Dialog open onOpenChange={(open) => useIde.getState().setSettingsOpen(open)}>
      <DialogContent className="settings-dialog">
        <div className="settings">
          <DialogTitle>模型</DialogTitle>
          <DialogDescription>
            接口兼容 OpenAI。拉取列表会读取模型名，有的服务还会带上上下文长度。窗口用来裁掉更早的对话，并显示这一次占了多少。密钥只留在这台电脑上。
          </DialogDescription>
          <div className="presets">
            {PRESETS.map((preset) => (
              <Button
                key={preset.name}
                size="sm"
                variant="outline"
                onClick={() => {
                  setModels([])
                  useIde.getState().updateSettings({ baseUrl: preset.baseUrl, model: preset.model, contextWindow: preset.contextWindow })
                }}
              >
                {preset.name}
              </Button>
            ))}
          </div>
          <label className="field">
            <span>接口地址</span>
            <Input
              value={settings.baseUrl}
              onChange={(event) => {
                setModels([])
                useIde.getState().updateSettings({ baseUrl: event.target.value })
              }}
            />
          </label>
          <label className="field">
            <span>模型</span>
            <Input value={settings.model} onChange={(event) => useIde.getState().updateSettings({ model: event.target.value })} />
          </label>
          <div className="compose-bar">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void pull()}>{busy ? '拉取中' : '拉取模型'}</Button>
            <span>{note}</span>
          </div>
          {models.length > 0 && (
            <div className="model-list">
              <Input value={filter} placeholder="筛选模型" onChange={(event) => setFilter(event.target.value)} aria-label="筛选模型" />
              <div className="model-scroll">
                {shown.map((model) => (
                  <button key={model.id} type="button" className={model.id === settings.model ? 'on' : ''} onClick={() => pick(model)}>
                    <span>{model.id}</span>
                    <em>{model.contextWindow ? formatTokens(model.contextWindow) : ''}</em>
                  </button>
                ))}
                {shown.length === 0 && <p>没有匹配的模型</p>}
              </div>
            </div>
          )}
          <label className="field">
            <span>上下文窗口</span>
            <Input
              value={windowText}
              inputMode="numeric"
              aria-label="上下文窗口"
              onChange={(event) => setWindowDraft(event.target.value.replace(/[^\d]/g, ''))}
              onBlur={commitWindow}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitWindow()
              }}
            />
          </label>
          <div className="presets">
            {WINDOWS.map((size) => (
              <Button key={size} size="sm" variant="outline" className={settings.contextWindow === size ? 'border-[var(--text)] text-[var(--text)]' : ''} onClick={() => { setWindowDraft(null); useIde.getState().updateSettings({ contextWindow: size }) }}>
                {formatTokens(size)}
              </Button>
            ))}
          </div>
          <label className="field">
            <span>API Key，本地模型可以空着</span>
            <Input type="password" value={settings.apiKey} autoComplete="off" onChange={(event) => useIde.getState().updateSettings({ apiKey: event.target.value })} />
          </label>
          <label className="check">
            <input type="checkbox" checked={settings.autoApply} onChange={(event) => useIde.getState().updateSettings({ autoApply: event.target.checked })} />
            直接写入修改。关掉后，每一处改动先给你看差异。
          </label>
          <label className="check">
            <input type="checkbox" checked={settings.confirmTerminal} onChange={(event) => useIde.getState().updateSettings({ confirmTerminal: event.target.checked })} />
            跑 PowerShell 之前先问一声。
          </label>
        </div>
      </DialogContent>
    </Dialog>
  )
}
