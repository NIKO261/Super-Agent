import { activeLimit } from '../agent/budget'
import { emptyUsage, formatPercent, formatRate, formatTokens } from '../agent/usage'
import { useIde } from '../model/store'

function useMeter() {
  const contextWindow = useIde((state) => state.settings.contextWindow ?? 32768)
  const tokenBudget = useIde((state) => activeLimit(state.settings.maxSessionTokens))
  const requestBudget = useIde((state) => activeLimit(state.settings.maxRequests))
  const running = useIde((state) => state.running)
  const liveRate = useIde((state) => state.liveRate)
  const usage = useIde((state) => state.sessions.find((item) => item.id === state.activeSessionId)?.usage ?? emptyUsage)
  const rate = running ? liveRate : usage.tokensPerSecond
  const cache = usage.cachePromptTokens > 0 ? usage.cachedTokens / usage.cachePromptTokens : null
  const sessionTokens = usage.promptTokens + usage.completionTokens
  const fill = contextWindow > 0 ? Math.min(1, usage.lastPromptTokens / contextWindow) : 0
  const budgetFill = tokenBudget ? Math.min(1, sessionTokens / tokenBudget) : 0
  return {
    contextWindow,
    lastPrompt: usage.lastPromptTokens,
    sessionTokens,
    rate,
    cache,
    fill,
    tokenBudget,
    requestBudget,
    budgetFill,
    budget: budgetText(sessionTokens, tokenBudget, requestBudget),
  }
}

function budgetText(sessionTokens: number, tokenBudget: number | null, requestBudget: number | null): string {
  const parts: string[] = []
  if (tokenBudget != null) parts.push(`token ${formatTokens(sessionTokens)}/${formatTokens(tokenBudget)}`)
  if (requestBudget != null) parts.push(`${requestBudget} 次/轮`)
  return parts.join(' · ')
}

export function StatusMeter() {
  const meter = useMeter()
  return (
    <>
      <span title="最近一次请求的提示词 / 上下文窗口">上下文 {formatTokens(meter.lastPrompt)}/{formatTokens(meter.contextWindow)}</span>
      <span className="ctx" title="上下文占用"><i style={{ width: `${meter.fill * 100}%` }} /></span>
      <span title="生成速度">{formatRate(meter.rate)} tok/s</span>
      <span title="本会话提示词与补全之和">本会话 {formatTokens(meter.sessionTokens)}</span>
      {meter.budget && <span title="本会话估计 token / 上限，以及一轮里最多几次请求">预算 {meter.budget}</span>}
      <span title="提示词里命中缓存的比例">缓存 {formatPercent(meter.cache)}</span>
    </>
  )
}

export function PanelMeter() {
  const meter = useMeter()
  return (
    <div className="meter">
      <div>
        <span>上下文</span>
        <b>{formatTokens(meter.lastPrompt)} / {formatTokens(meter.contextWindow)}</b>
        <i className="bar"><i style={{ width: `${meter.fill * 100}%` }} /></i>
      </div>
      <div>
        <span>速度</span>
        <b>{formatRate(meter.rate)} tok/s</b>
      </div>
      <div>
        <span>本会话</span>
        <b>{formatTokens(meter.sessionTokens)}</b>
      </div>
      {meter.budget && (
        <div>
          <span>预算</span>
          <b title="本会话估计 token / 上限，以及一轮里最多几次请求">{meter.budget}</b>
          {meter.tokenBudget != null && <i className="bar"><i style={{ width: `${meter.budgetFill * 100}%` }} /></i>}
        </div>
      )}
      <div>
        <span>缓存</span>
        <b>{formatPercent(meter.cache)}</b>
      </div>
    </div>
  )
}
