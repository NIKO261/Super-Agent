/**
 * Commands typed at `/` in the Agent box.
 * A prompt command becomes a full instruction before it is sent.
 * Local commands never go out as a bare token.
 */
export type SlashKind = 'prompt' | 'ui' | 'help' | 'new'

export type SlashCommand = {
  id: string
  /** Menu token, without the slash. */
  name: string
  /** Short English alias, without the slash. */
  alias: string
  hint: string
  extra: readonly string[]
  kind: SlashKind
  /** What a prompt command expands into. Empty for local commands. */
  instruction: string
  /** Ask the model not to edit. Uses the read-only system section. */
  readonly: boolean
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  {
    id: 'explain',
    name: '解释',
    alias: 'explain',
    hint: '解释当前文件或选区，只读',
    extra: [],
    kind: 'prompt',
    instruction: '解释当前文件或选区在做什么，包括关键逻辑和边界。只读，不要修改文件。',
    readonly: true,
  },
  {
    id: 'fix',
    name: '修复',
    alias: 'fix',
    hint: '修好当前文件或选区里的问题',
    extra: ['repair'],
    kind: 'prompt',
    instruction: '修复当前文件或选区里的 bug。只做必要的改动，改完核对。',
    readonly: false,
  },
  {
    id: 'review',
    name: '审查',
    alias: 'review',
    hint: '审查当前文件或选区，只读',
    extra: [],
    kind: 'prompt',
    instruction: '审查当前文件或选区，指出 bug、风险和缺的检查。不要修改文件。',
    readonly: true,
  },
  {
    id: 'test',
    name: '测试',
    alias: 'test',
    hint: '补上或修好测试',
    extra: ['tests'],
    kind: 'prompt',
    instruction: '为当前文件或选区补上或修好测试。不要删掉或削弱已有测试来让它通过，改完跑项目自己的检查。',
    readonly: false,
  },
  {
    id: 'ask',
    name: '只读',
    alias: 'ask',
    hint: '只回答，不改文件',
    extra: ['问', 'readonly'],
    kind: 'prompt',
    instruction: '只根据当前文件或选区回答，不要修改任何文件。',
    readonly: true,
  },
  {
    id: 'ui',
    name: '界面',
    alias: 'ui',
    hint: '打开界面模式',
    extra: ['frontend'],
    kind: 'ui',
    instruction: '',
    readonly: false,
  },
  {
    id: 'refactor',
    name: '重构',
    alias: 'refactor',
    hint: '整理当前文件或选区，行为不变',
    extra: [],
    kind: 'prompt',
    instruction: '重构当前文件或选区，保持对外行为不变。只整理结构，改完核对。',
    readonly: false,
  },
  {
    id: 'new',
    name: '新对话',
    alias: 'new',
    hint: '开始一轮新的对话',
    extra: [],
    kind: 'new',
    instruction: '',
    readonly: false,
  },
  {
    id: 'help',
    name: '帮助',
    alias: 'help',
    hint: '列出可用的 / 命令',
    extra: ['?'],
    kind: 'help',
    instruction: '',
    readonly: false,
  },
]

export function slashTokens(command: SlashCommand): string[] {
  return [command.name, command.alias, ...command.extra]
}

/** `/query` being typed at the caret. Null when the slash is not a command token. */
export function slashQuery(text: string, caret: number): string | null {
  const match = /(^|\s)\/([^\s/]*)$/.exec(text.slice(0, caret))
  if (!match) return null
  return match[2] ?? ''
}

export function findSlash(token: string, commands: readonly SlashCommand[] = SLASH_COMMANDS): SlashCommand | undefined {
  const query = token.trim().toLowerCase()
  if (!query) return undefined
  return commands.find((command) => slashTokens(command).some((item) => item.toLowerCase() === query))
}

function scoreCommand(command: SlashCommand, query: string): number {
  const names = slashTokens(command).map((item) => item.toLowerCase())
  if (names.includes(query)) return 1000
  const primary = [command.name, command.alias].map((item) => item.toLowerCase())
  if (primary.some((item) => item.startsWith(query))) return 800
  // Extra aliases such as repair / frontend join once the prefix is unambiguous.
  if (query.length >= 3 && command.extra.some((item) => item.toLowerCase().startsWith(query))) return 760
  return 0
}

/** Empty query keeps catalog order. A query ranks exact tokens, then prefixes. */
export function filterSlash(query: string, commands: readonly SlashCommand[] = SLASH_COMMANDS): SlashCommand[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...commands]
  return commands
    .map((command, index) => ({ command, index, score: scoreCommand(command, q) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((row) => row.command)
}

/** Hide the menu after Escape, and hide it when nothing matches, so plain text can still be sent. */
export function visibleSlash(query: string | null, dismissed: string | null, commands: readonly SlashCommand[] = SLASH_COMMANDS): SlashCommand[] {
  if (query == null || query === dismissed) return []
  return filterSlash(query, commands)
}

export type SlashAccept = {
  type: SlashKind
  text: string
  caret: number
}

/** Replace the slash token at the caret. Prompt commands leave an editable instruction. */
export function acceptSlash(text: string, caret: number, command: SlashCommand): SlashAccept | null {
  const upto = text.slice(0, caret)
  const match = /(^|\s)\/([^\s/]*)$/.exec(upto)
  if (!match) return null
  const tokenStart = upto.length - (match[2]?.length ?? 0) - 1
  const insertion = command.kind === 'prompt' ? `${command.instruction} ` : ''
  const after = text.slice(caret)
  // Drop the space that separated a local command when nothing follows it.
  const head = !insertion && after.trim() === '' ? text.slice(0, tokenStart).replace(/\s$/, '') : text.slice(0, tokenStart)
  const next = head + insertion + after
  return { type: command.kind, text: next, caret: head.length + insertion.length }
}

/** Insert at the caret when the slash token is already gone, as from the help list. */
export function applyCommand(text: string, caret: number, command: SlashCommand): SlashAccept {
  const accepted = acceptSlash(text, caret, command)
  if (accepted) return accepted
  const insertion = command.kind === 'prompt' ? `${command.instruction} ` : ''
  return { type: command.kind, text: text.slice(0, caret) + insertion + text.slice(caret), caret: caret + insertion.length }
}

export type SubmitPlan =
  | { type: 'send'; text: string; readonly: boolean }
  | { type: 'help' }
  | { type: 'new'; rest: string }
  | { type: 'ui'; rest: string }

function joinInstruction(instruction: string, rest: string): string {
  return rest ? `${instruction} ${rest}` : instruction
}

/** A message that already is (or starts with) a prompt command's instruction. */
function commandFromBody(text: string, commands: readonly SlashCommand[]): SlashCommand | undefined {
  const trimmed = text.trim()
  return commands.find((command) => command.kind === 'prompt' && (trimmed === command.instruction || trimmed.startsWith(`${command.instruction} `) || trimmed.startsWith(`${command.instruction}\n`)))
}

/**
 * Turn a draft into a send, or a local action.
 * Unknown `/foo` stays ordinary text. `/help` with extra words also stays text, so a sentence is not swallowed.
 * `/new` keeps any trailing words in the box instead of sending them.
 */
export function resolveSubmit(text: string, commands: readonly SlashCommand[] = SLASH_COMMANDS): SubmitPlan {
  const slash = /^\s*\/([^\s/]+)([\s\S]*)$/.exec(text)
  if (slash) {
    const command = findSlash(slash[1] ?? '', commands)
    const rest = (slash[2] ?? '').trim()
    if (!command) return { type: 'send', text, readonly: false }
    if (command.kind === 'help') return rest ? { type: 'send', text, readonly: false } : { type: 'help' }
    if (command.kind === 'new') return { type: 'new', rest }
    if (command.kind === 'ui') return { type: 'ui', rest }
    return { type: 'send', text: joinInstruction(command.instruction, rest), readonly: command.readonly }
  }
  const known = commandFromBody(text, commands)
  if (known) return { type: 'send', text, readonly: known.readonly }
  return { type: 'send', text, readonly: false }
}

export type ComposeMenu = 'mention' | 'slash' | 'help'

export type ComposeAction =
  | { type: 'move'; menu: ComposeMenu; dir: 1 | -1 }
  | { type: 'accept'; menu: ComposeMenu }
  | { type: 'dismiss'; menu: ComposeMenu }
  | { type: 'send' }
  | { type: 'noop' }

type ComposeKey = { key: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; isComposing?: boolean }

/** Keys for the @ menu, the slash menu, and the help list. Ctrl/Cmd+Enter always sends. */
export function composeAction(event: ComposeKey, menu: ComposeMenu | null): ComposeAction {
  if (event.isComposing) return { type: 'noop' }
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') return { type: 'send' }
  if (!menu) return { type: 'noop' }
  if (event.key === 'Escape') return { type: 'dismiss', menu }
  if (event.key === 'ArrowDown') return { type: 'move', menu, dir: 1 }
  if (event.key === 'ArrowUp') return { type: 'move', menu, dir: -1 }
  const plain = !event.shiftKey && !event.ctrlKey && !event.metaKey
  if (plain && (event.key === 'Enter' || event.key === 'Tab')) return { type: 'accept', menu }
  return { type: 'noop' }
}
