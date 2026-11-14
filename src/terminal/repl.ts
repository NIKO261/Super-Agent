import { opensBody } from '../ax/parse'

export type ReplState = {
  cwd: string
  mode: 'ready' | 'body'
  buffer: string[]
  line: string
  draft: string
  history: string[]
  hist: number
}

export type ReplEffect =
  | { type: 'write'; text: string }
  | { type: 'setline'; text: string }
  | { type: 'run'; script: string }
  | { type: 'prompt' }
  | { type: 'complete'; line: string }

export function createRepl(cwd = ''): ReplState {
  return { cwd, mode: 'ready', buffer: [], line: '', draft: '', history: [], hist: 0 }
}

export function promptOf(cwd: string, mode: ReplState['mode']): string {
  if (mode === 'body') return '… '
  return cwd ? `${cwd}> ` : '/> '
}

export function feedRepl(state: ReplState, chunk: string): { state: ReplState; effects: ReplEffect[] } {
  const next: ReplState = {
    ...state,
    buffer: state.buffer.slice(),
    history: state.history.slice(),
  }
  const effects: ReplEffect[] = []
  const redraw = () => effects.push({ type: 'setline', text: next.line })
  let index = 0
  while (index < chunk.length) {
    if (chunk.startsWith('\x1b[A', index)) {
      browse(next, -1)
      redraw()
      index += 3
      continue
    }
    if (chunk.startsWith('\x1b[B', index)) {
      browse(next, 1)
      redraw()
      index += 3
      continue
    }
    if (chunk.startsWith('\x1b[C', index) || chunk.startsWith('\x1b[D', index)) {
      index += 3
      continue
    }
    if (chunk.startsWith('\x1b', index)) {
      index += 1
      continue
    }
    const ch = chunk[index] ?? ''
    index += 1
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && chunk[index] === '\n') index += 1
      effects.push({ type: 'write', text: '\r\n' })
      submit(next, effects)
      continue
    }
    if (ch === '\x7f' || ch === '\b') {
      const chars = [...next.line]
      chars.pop()
      next.line = chars.join('')
      next.hist = next.history.length
      redraw()
      continue
    }
    if (ch === '\x03') {
      next.line = ''
      next.buffer = []
      next.mode = 'ready'
      next.hist = next.history.length
      effects.push({ type: 'write', text: '^C\r\n' }, { type: 'prompt' })
      continue
    }
    if (ch === '\t' && next.mode === 'ready') {
      effects.push({ type: 'complete', line: next.line })
      continue
    }
    if (ch < ' ' && ch !== '\t') continue
    next.line += ch
    next.hist = next.history.length
    redraw()
  }
  return { state: next, effects }
}

function submit(state: ReplState, effects: ReplEffect[]) {
  const line = state.line
  state.line = ''
  state.hist = state.history.length
  state.draft = ''
  if (state.mode === 'body') {
    state.buffer.push(line)
    if (line === '.') {
      const script = state.buffer.join('\n')
      state.buffer = []
      state.mode = 'ready'
      effects.push({ type: 'run', script })
    } else {
      effects.push({ type: 'prompt' })
    }
    return
  }
  if (!line.trim()) {
    effects.push({ type: 'prompt' })
    return
  }
  state.history.push(line)
  state.hist = state.history.length
  if (opensBody(line)) {
    state.buffer = [line]
    state.mode = 'body'
    effects.push({ type: 'prompt' })
    return
  }
  effects.push({ type: 'run', script: line })
}

function browse(state: ReplState, direction: -1 | 1) {
  if (state.history.length === 0 || state.mode === 'body') return
  if (state.hist === state.history.length) state.draft = state.line
  const next = state.hist + direction
  if (next < 0 || next > state.history.length) return
  state.hist = next
  state.line = next === state.history.length ? state.draft : (state.history[next] ?? '')
}
