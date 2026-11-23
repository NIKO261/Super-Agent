/** True when this bubble can send the failed completion again. Hidden while a turn is running, and only on the latest turn. */
export function retryRequestVisible(
  running: boolean,
  messages: readonly { role: string; retryable?: boolean }[],
  index: number,
): boolean {
  if (running) return false
  if (index !== messages.length - 1) return false
  const message = messages[index]
  return message?.role === 'assistant' && message.retryable === true
}
