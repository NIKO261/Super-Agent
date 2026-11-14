import { ModelError } from './openai'

/** One short sentence for the chat bubble. Details stay in the message so the user can act on them. */
export function describeFailure(error: unknown, baseUrl: string): string {
  if (error instanceof ModelError) {
    if (error.network) return `连不上 ${baseUrl}。检查地址、网络，或本地模型服务有没有启动。`
    if (error.status === 401 || error.status === 403) return `接口拒绝了请求（HTTP ${error.status}）。检查 API Key。${tail(error.message)}`
    if (error.status === 404) return `接口或模型不存在（HTTP 404）。检查接口地址和模型名。${tail(error.message)}`
    if (error.status === 429) return `请求太频繁或额度用完（HTTP 429）。${tail(error.message)}`
    return `模型接口出错。${tail(error.message)}`
  }
  if (error instanceof Error && error.name === 'AbortError') return '已停止'
  return `Agent 没有跑完：${error instanceof Error ? error.message.slice(0, 160) : '未知错误'}`
}

function tail(message: string): string {
  return message ? message.slice(0, 180) : ''
}
