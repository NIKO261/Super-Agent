/** Keep the composer text when a send cannot start. Clearing first drops the draft. */
export function draftToSend(text: string, running: boolean): { next: string; outgoing: string | null } {
  const trimmed = text.trim()
  if (running || !trimmed) return { next: text, outgoing: null }
  return { next: '', outgoing: trimmed }
}
