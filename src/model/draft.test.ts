import { describe, expect, it } from 'vitest'
import { draftToSend } from './draft'

describe('draftToSend', () => {
  it('keeps the draft while the agent is running', () => {
    expect(draftToSend('  fix the test  ', true)).toEqual({ next: '  fix the test  ', outgoing: null })
  })

  it('sends a trimmed message and clears the box', () => {
    expect(draftToSend('  fix the test  ', false)).toEqual({ next: '', outgoing: 'fix the test' })
  })

  it('does not send blank text', () => {
    expect(draftToSend('   ', false)).toEqual({ next: '   ', outgoing: null })
  })
})
