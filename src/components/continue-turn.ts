/** True when this bubble can resume a turn that paused on the round cap or a budget cap. Hidden while a turn is running, and only on the latest turn. A retryable failure keeps 重试请求 instead. */
export function continueTurnVisible(
  running: boolean,
  messages: readonly { role: string; continuable?: boolean; retryable?: boolean }[],
  index: number,
): boolean {
  if (running) return false
  if (index !== messages.length - 1) return false
  const message = messages[index]
  if (!message || message.role !== 'assistant' || message.continuable !== true) return false
  if (message.retryable === true) return false
  return true
}
