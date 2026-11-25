import type { ToolView } from '../agent/loop'
import type { OaiMessage, Settings } from '../agent/openai'
import type { PromptMode } from '../agent/prompt'
import type { SessionUsage } from '../agent/usage'
import type { TurnCheckpoint } from './turn-recovery'

export type IdeSettings = Settings & {
  autoApply: boolean
  confirmTerminal: boolean
  folder: string | null
  /** Display name. Empty means the folder's last path segment, or lumen. */
  label: string
}

export type UiMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
  tools?: ToolView[]
  /** How many pictures went with this turn. The bytes live only in the live transcript. */
  images?: number
  /** The last completion failed. Shown only while this bubble is still the latest turn. */
  retryable?: boolean
  /** Paused after the tool-round cap or a request/token cap. A button resumes this turn. Not a failure. */
  continuable?: boolean
  /** Model error text on the bubble. It is not part of the transcript. */
  failure?: string
  /** Completions already attempted in this user turn, including the one that failed. */
  requestsSent?: number
  /** Prompt for this turn. A retry uses the same one. */
  promptMode?: PromptMode
}

export type Session = {
  id: string
  title: string
  messages: UiMessage[]
  transcript: OaiMessage[]
  updatedAt: number
  usage?: SessionUsage
}

export type BufferState = {
  content: string
  saved: string
}

export type SelectionState = {
  path: string
  startLine: number
  endLine: number
  text: string
}

export type ReviewState = {
  path: string
  before: string
  after: string
  resolve: (accepted: boolean) => void
}

export type PendingCommand = {
  command: string
  resolve: (accepted: boolean) => void
}

export type TreeComposer = {
  kind: 'file' | 'dir' | 'rename'
  dir: string
  from?: string
  value: string
}

export const defaultSettings: IdeSettings = {
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: 'qwen2.5-coder:7b',
  apiKey: '',
  contextWindow: 32768,
  autoApply: true,
  confirmTerminal: false,
  folder: null,
  label: '',
}

export type Persisted = {
  version: 1
  settings: IdeSettings
  sessions: Session[]
  activeSessionId: string
  tabs: string[]
  activePath: string | null
  files: Record<string, string> | null
  drafts: Record<string, string>
  expanded: string[]
  sidebarWidth: number
  agentWidth: number
  terminalHeight: number
  sidebarOpen: boolean
  agentOpen: boolean
  terminalOpen: boolean
  wrap: boolean
  /**
   * Recoverable turns. Missing on older saves, which means none.
   * `recoveryDraft` is not stored; the prompt stays on the checkpoint until undo.
   */
  undo?: TurnCheckpoint[]
  /** Project id at save time. A matching key is the same workspace after restart. */
  workspaceKey?: string
}
