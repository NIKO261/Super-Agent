import { describe, expect, it } from 'vitest'
import { createRepl, feedRepl, promptOf } from './repl'

describe('repl', () => {
  it('runs a line and holds a body until the dot', () => {
    let state = createRepl('')
    let step = feedRepl(state, 'ls\n')
    expect(step.effects.some((effect) => effect.type === 'run' && effect.script === 'ls')).toBe(true)
    state = step.state
    step = feedRepl(state, 'rp a.txt\n')
    expect(step.state.mode).toBe('body')
    expect(step.effects.some((effect) => effect.type === 'run')).toBe(false)
    step = feedRepl(step.state, 'old\n~\nnew\n.\n')
    const run = step.effects.find((effect) => effect.type === 'run')
    expect(run && run.type === 'run' ? run.script : '').toBe('rp a.txt\nold\n~\nnew\n.')
    expect(step.state.mode).toBe('ready')
    expect(promptOf('src', 'ready')).toBe('src> ')
  })

  it('treats enter as one submit whether the terminal sends CR or CRLF', () => {
    const cr = feedRepl(createRepl(''), 'ls\r')
    expect(cr.effects.filter((effect) => effect.type === 'run')).toHaveLength(1)
    const crlf = feedRepl(createRepl(''), 'ls\r\n')
    expect(crlf.effects.filter((effect) => effect.type === 'run')).toHaveLength(1)
    expect(crlf.state.mode).toBe('ready')
  })

  it('recalls history and cancels with ctrl-c', () => {
    let state = createRepl('src')
    state = feedRepl(state, 'pwd\n').state
    const up = feedRepl(state, '\x1b[A')
    expect(up.state.line).toBe('pwd')
    const cancelled = feedRepl(up.state, '\x03')
    expect(cancelled.state.line).toBe('')
    expect(cancelled.state.mode).toBe('ready')
  })
})
