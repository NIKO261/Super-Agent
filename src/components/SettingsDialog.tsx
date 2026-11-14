import { useState } from 'react'
import { probe } from '../agent/openai'
import { useIde } from '../model/store'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'

const PRESETS = [
  { name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:7b' },
  { name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', model: 'local-model' },
  { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' },
  { name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'qwen/qwen-2.5-coder-32b-instruct' },
]

export function SettingsDialog() {
  const settings = useIde((state) => state.settings)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)

  async function test() {
    setBusy(true)
    setNote('')
    try {
      const models = await probe(settings, AbortSignal.timeout(4000))
      setNote(models.length ? `已连通。看到 ${models.slice(0, 3).join('、')}` : '已连通，但没有列出模型。')
    } catch (error) {
      setNote(error instanceof Error ? error.message.slice(0, 180) : '没有连通')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => useIde.getState().setSettingsOpen(open)}>
      <DialogContent>
        <div className="settings">
          <DialogTitle>模型</DialogTitle>
          <DialogDescription>
            接口兼容 OpenAI。Ax 终端本身不需要模型；只有 Agent 和 Ctrl+K 改写会用到这里。密钥只留在这台电脑上。
          </DialogDescription>
          <div className="presets">
            {PRESETS.map((preset) => (
              <Button key={preset.name} size="sm" variant="outline" onClick={() => useIde.getState().updateSettings({ baseUrl: preset.baseUrl, model: preset.model })}>
                {preset.name}
              </Button>
            ))}
          </div>
          <label className="field">
            <span>接口地址</span>
            <Input value={settings.baseUrl} onChange={(event) => useIde.getState().updateSettings({ baseUrl: event.target.value })} />
          </label>
          <label className="field">
            <span>模型</span>
            <Input value={settings.model} onChange={(event) => useIde.getState().updateSettings({ model: event.target.value })} />
          </label>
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
          <div className="compose-bar">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void test()}>{busy ? '测试中' : '测试连接'}</Button>
            <span>{note}</span>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
