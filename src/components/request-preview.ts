import { supportsVision } from '../agent/catalog'
import { turnToSend } from '../agent/images'
import type { OaiMessage } from '../agent/openai'
import { buildRequestPreview, contextNotes, previewSummary, type MentionFile, type RequestPreview } from '../agent/preview'
import { userContent, wantsFrontend, type PromptMode } from '../agent/prompt'
import type { VerificationState } from '../model/verification'
import { resolveSubmit } from './slash'

export type ComposePreview =
  | { kind: 'empty' }
  | { kind: 'local' }
  | { kind: 'no-vision' }
  | { kind: 'ready'; preview: RequestPreview; mode: PromptMode }

/** What the compose box would send, using the same fitting path as runTurn. */
export function composePreview(input: {
  transcript: readonly OaiMessage[]
  draft: string
  images: readonly string[]
  model: string
  contextWindow?: number
  frontend: boolean
  selection: { path: string; startLine: number; endLine: number; text: string } | null
  activePath: string | null
  mentions: readonly MentionFile[]
  /** Same in-memory evidence the status bar is showing. */
  verification?: VerificationState | null
  /** Same caps the send will use. Inactive caps add nothing. */
  maxRequests?: number
  maxSessionTokens?: number
  /** Completions already sent in this user turn. The compose box passes 0 before the first send. */
  requestsSent?: number
  /** Prompt + completion tokens already counted for the session. */
  sessionTokens?: number
  /**
   * 0-based tool round. The compose box omits this and previews round 1 of a new stretch.
   * A mid-stretch resume passes that stretch's current round.
   */
  toolRound?: number
  /** Stretch length. Omit to use the fixed tool-round cap. */
  maxToolRounds?: number
  /**
   * Workspace-relative paths with unsaved editor text.
   * The compose box and a mid-stretch resume pass the paths that are dirty now.
   */
  unsavedPaths?: readonly string[] | null
}): ComposePreview {
  const plan = resolveSubmit(input.draft)
  if (plan.type === 'help' || plan.type === 'new') return { kind: 'local' }
  if (plan.type === 'ui' && !plan.rest.trim() && input.images.length === 0) return { kind: 'local' }
  const text = plan.type === 'ui' ? plan.rest : plan.text
  const mode = plan.type === 'ui' ? 'frontend' : plan.readonly ? 'readonly' : input.frontend ? 'frontend' : undefined
  const vision = supportsVision(input.model)
  const send = turnToSend(text, input.images.length, vision)
  if (!send.ok) return send.reason === 'no-vision' ? { kind: 'no-vision' } : { kind: 'empty' }
  const resolved = mode ?? (wantsFrontend(send.text) ? 'frontend' : 'default')
  const user = userContent(send.text, contextNotes({
    selection: input.selection,
    activePath: input.activePath,
    mentions: input.mentions,
  }))
  return {
    kind: 'ready',
    mode: resolved,
    preview: buildRequestPreview({
      transcript: input.transcript,
      user,
      images: send.images ? input.images : undefined,
      model: input.model,
      contextWindow: input.contextWindow,
      mode: resolved,
      verification: input.verification,
      maxRequests: input.maxRequests,
      maxSessionTokens: input.maxSessionTokens,
      requestsSent: input.requestsSent,
      sessionTokens: input.sessionTokens,
      toolRound: input.toolRound,
      maxToolRounds: input.maxToolRounds,
      unsavedPaths: input.unsavedPaths,
    }),
  }
}

export { previewSummary }
