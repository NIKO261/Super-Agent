import type { ContentPart } from './usage'

export const MAX_IMAGES = 4
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const IMAGE_DATA_URL = /^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/]+={0,2}$/i

export function isAllowedImageType(type: string): boolean {
  return IMAGE_TYPES.has(type)
}

/** Only inline image bytes. A remote URL is not sent on the user's behalf. */
export function isImageDataUrl(url: string): boolean {
  return IMAGE_DATA_URL.test(url)
}

/**
 * OpenAI-style content. No images means a plain string, so models that only
 * accept text keep the request they already understand.
 */
export function userContentParts(text: string, images: readonly string[]): string | ContentPart[] {
  const urls = images.filter(isImageDataUrl)
  if (urls.length === 0) return text
  const parts: ContentPart[] = []
  if (text) parts.push({ type: 'text', text })
  for (const url of urls) parts.push({ type: 'image_url', image_url: { url } })
  return parts
}

/** Drop image bytes before local storage. The live transcript is left untouched. */
export function diskContent(content: string | ContentPart[] | null): string | null {
  if (typeof content === 'string' || content == null) return content
  return content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
}

export function diskTranscript<T extends { content: string | ContentPart[] | null }>(messages: T[]): T[] {
  return messages.map((message) => {
    const content = diskContent(message.content)
    return content === message.content ? message : { ...message, content }
  })
}

export type TurnToSend =
  | { ok: true; text: string; images: boolean }
  | { ok: false; reason: 'empty' | 'no-vision' }

/** Refuse to send attached images to a model that will not receive them. Leave the draft alone. */
export function turnToSend(text: string, imageCount: number, vision: boolean): TurnToSend {
  if (imageCount > 0 && !vision) return { ok: false, reason: 'no-vision' }
  const trimmed = text.trim()
  if (!trimmed && imageCount === 0) return { ok: false, reason: 'empty' }
  if (!trimmed) return { ok: true, text: '请看附图。', images: true }
  return { ok: true, text: trimmed, images: imageCount > 0 }
}
