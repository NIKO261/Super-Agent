import { useState } from 'react'
import { catalogModel, modelLabel, PROVIDER_PRESETS, providerModels, supportsVision } from '../agent/catalog'
import { listModels, ModelError } from '../agent/openai'
import { formatTokens, suggestContext, type RemoteModel } from '../agent/usage'
import { useIde } from '../model/store'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'

const WINDOWS = [8192, 16384, 32768, 131072, 200000, 1_000_000]

export function SettingsDialog() {
  const settings = useIde((state) => state.settings)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [models, setModels] = useState<RemoteModel[]>([])
  const [filter, setFilter] = useState('')
  const [windowDraft, setWindowDraft] = useState<string | null>(null)
  const [requestDraft, setRequestDraft] = useState<string | null>(null)
  const [tokenDraft, setTokenDraft] = useState<string | null>(null)
  const windowText = windowDraft ?? String(settings.contextWindow ?? 32768)
  const requestText = requestDraft ?? (settings.maxRequests ? String(settings.maxRequests) : '')
  const tokenText = tokenDraft ?? (settings.maxSessionTokens ? String(settings.maxSessionTokens) : '')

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
    setWindowDraft(null)
    useIde.getState().updateSettings({ model: model.id, ...(contextWindow ? { contextWindow } : {}) })
  }

  function commitWindow() {
    const value = Number(windowText)
    setWindowDraft(null)
    if (!Number.isFinite(value)) return
    useIde.getState().updateSettings({ contextWindow: Math.min(2_000_000, Math.max(1024, Math.round(value))) })
  }

  function commitLimit(raw: string, key: 'maxRequests' | 'maxSessionTokens', clear: () => void) {
    clear()
    const digits = raw.trim()
    if (!digits) {
      useIde.getState().updateSettings({ [key]: undefined })
      return
    }
    const value = Number(digits)
    if (!Number.isFinite(value) || value <= 0) {
      useIde.getState().updateSettings({ [key]: undefined })
      return
    }
    useIde.getState().updateSettings({ [key]: Math.min(1_000_000_000, Math.floor(value)) })
  }

  const shown = models.filter((model) => {
    const query = filter.trim().toLowerCase()
    if (!query) return true
    return model.id.toLowerCase().includes(query) || modelLabel(model.id).toLowerCase().includes(query)
  })
  const named = providerModels(settings.baseUrl)

  return (
    <Dialog open onOpenChange={(open) => useIde.getState().setSettingsOpen(open)}>
      <DialogContent className="settings-dialog">
        <div className="settings">
          <DialogTitle>模型</DialogTitle>
          <DialogDescription>
            接口兼容 OpenAI。拉取列表会读取模型名，有的服务还会带上上下文长度。窗口用来裁掉更早的对话，并显示这一次占了多少。Command Code 里可以选 DeepSeek V4.1 Flash，上下文按 100 万计算；选中后可以在对话里附上图片。密钥只留在这台电脑上。
          </DialogDescription>
          <div className="presets">
            {PROVIDER_PRESETS.map((preset) => (
              <Button
                key={preset.name}
                size="sm"
                variant="outline"
                onClick={() => {
                  setModels([])
                  setWindowDraft(null)
                  useIde.getState().updateSettings({ baseUrl: preset.baseUrl, model: preset.model, contextWindow: preset.contextWindow })
                }}
              >
                {preset.name}
              </Button>
            ))}
          </div>
          {named.length > 0 && (
            <div className="field">
              <span>可选模型</span>
              <div className="presets" role="group" aria-label="可选模型">
                {named.map((model) => (
                  <Button
                    key={model.id}
                    size="sm"
                    variant="outline"
                    className={settings.model === model.id ? 'border-[var(--text)] text-[var(--text)]' : ''}
                    title={model.vision ? `上下文 ${formatTokens(model.contextWindow)}，可看图片` : `上下文 ${formatTokens(model.contextWindow)}`}
                    onClick={() => {
                      setWindowDraft(null)
                      useIde.getState().updateSettings({ model: model.id, contextWindow: model.contextWindow })
                    }}
                  >
                    {model.name}
                  </Button>
                ))}
              </div>
            </div>
          )}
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
            <Input
              value={settings.model}
              onChange={(event) => useIde.getState().updateSettings({ model: event.target.value })}
              onBlur={(event) => {
                const known = catalogModel(event.target.value.trim())
                if (!known) return
                setWindowDraft(null)
                useIde.getState().updateSettings({ model: known.id, contextWindow: known.contextWindow })
              }}
            />
          </label>
          <div className="compose-bar">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void pull()}>{busy ? '拉取中' : '拉取模型'}</Button>
            <span>{note}</span>
          </div>
          {models.length > 0 && (
            <div className="model-list">
              <Input value={filter} placeholder="筛选模型" onChange={(event) => setFilter(event.target.value)} aria-label="筛选模型" />
              <div className="model-scroll">
                {shown.map((model) => {
                  const context = model.contextWindow ?? suggestContext(model.id)
                  const vision = supportsVision(model.id)
                  const meta = [context ? formatTokens(context) : '', vision ? '可看图' : ''].filter(Boolean).join(' · ')
                  return (
                    <button key={model.id} type="button" className={model.id === settings.model ? 'on' : ''} title={model.id} onClick={() => pick(model)}>
                      <span>{modelLabel(model.id)}</span>
                      <em>{meta}</em>
                    </button>
                  )
                })}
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
          <label className="field">
            <span>单轮请求上限，空着不限制</span>
            <Input
              value={requestText}
              inputMode="numeric"
              aria-label="单轮请求上限"
              placeholder="不限制"
              onChange={(event) => setRequestDraft(event.target.value.replace(/[^\d]/g, ''))}
              onBlur={() => commitLimit(requestText, 'maxRequests', () => setRequestDraft(null))}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitLimit(requestText, 'maxRequests', () => setRequestDraft(null))
              }}
            />
          </label>
          <label className="field">
            <span>本会话 token 上限，空着不限制</span>
            <Input
              value={tokenText}
              inputMode="numeric"
              aria-label="本会话 token 上限"
              placeholder="不限制"
              onChange={(event) => setTokenDraft(event.target.value.replace(/[^\d]/g, ''))}
              onBlur={() => commitLimit(tokenText, 'maxSessionTokens', () => setTokenDraft(null))}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitLimit(tokenText, 'maxSessionTokens', () => setTokenDraft(null))
              }}
            />
          </label>
          <p>到了上限这一轮会停，已经写入的修改还在。调高上限后，在那条回复上点「继续」可以接着做这一轮，不会自动继续。token 按本地估计，用本会话的提示词加补全。</p>
        </div>
      </DialogContent>
    </Dialog>
  )
}
