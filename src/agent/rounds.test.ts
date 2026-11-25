import { describe, expect, it } from 'vitest'
import { MAX_ROUNDS, TOOL_ROUND_NOTICE_PREFIX, toolRoundNotice } from './rounds'

describe('tool-round notice wording', () => {
  it('counts from the 0-based stretch index and names how many rounds may follow', () => {
    expect(MAX_ROUNDS).toBe(12)
    expect(toolRoundNotice({ round: 0, maxRounds: 12 })).toBe(
      `${TOOL_ROUND_NOTICE_PREFIX}: This is tool round 1 of 12, so 11 further tool rounds may follow.`,
    )
    expect(toolRoundNotice({ round: 1, maxRounds: 12 })).toBe(
      `${TOOL_ROUND_NOTICE_PREFIX}: This is tool round 2 of 12, so 10 further tool rounds may follow.`,
    )
    expect(toolRoundNotice({ round: 10, maxRounds: 12 })).toBe(
      `${TOOL_ROUND_NOTICE_PREFIX}: This is tool round 11 of 12, so 1 further tool round may follow.`,
    )
  })

  it('tells the model to wrap up on the last round of the stretch', () => {
    expect(toolRoundNotice({ round: 11, maxRounds: 12 })).toBe(
      `${TOOL_ROUND_NOTICE_PREFIX}: This is tool round 12 of 12, so no further tool rounds may follow. This is the last tool round in this stretch. Finish in this reply and do not start tool work you cannot finish. Leave the workspace consistent. The user can continue the turn if needed.`,
    )
    expect(toolRoundNotice({ round: 11.8, maxRounds: 12 })).toBe(toolRoundNotice({ round: 11, maxRounds: 12 }))
    expect(toolRoundNotice({ round: 0, maxRounds: 1 })).toContain('This is the last tool round in this stretch.')
  })

  it('stays on the fixed cap when the position is missing or invalid', () => {
    expect(toolRoundNotice()).toBe(toolRoundNotice({ round: 0, maxRounds: MAX_ROUNDS }))
    expect(toolRoundNotice(null)).toBe(toolRoundNotice())
    expect(toolRoundNotice({ round: Number.NaN, maxRounds: 0 })).toBe(toolRoundNotice())
    expect(toolRoundNotice({ round: -3, maxRounds: -1 })).toBe(toolRoundNotice())
  })
})
