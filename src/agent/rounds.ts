/** Hard cap on tool rounds in one stretch of `resumeTurn`. Not a user setting. */
export const MAX_ROUNDS = 12

/** Stable prefix for the request-only tool-round notice. It is not stored on the transcript. */
export const TOOL_ROUND_NOTICE_PREFIX = 'Current tool-round budget'

export type ToolRoundBudget = {
  /**
   * 0-based index in the current stretch. This is `resumeTurn`'s loop variable,
   * not `requestsSent` or a request cap.
   */
  round?: number
  /** Stretch length. Defaults to `MAX_ROUNDS`. */
  maxRounds?: number
}

/**
 * English system notice for the payload that is about to be sent.
 * The tool-round cap is always active, so this is never omitted.
 * Counts are exact. The text names only the round position.
 */
export function toolRoundNotice(position?: ToolRoundBudget | null): string {
  const maxRounds = normalizeMax(position?.maxRounds)
  const round = normalizeRound(position?.round, maxRounds)
  const index = round + 1
  const follow = maxRounds - index
  const where = `This is tool round ${index} of ${maxRounds}, so ${followClause(follow)}.`
  if (follow > 0) return `${TOOL_ROUND_NOTICE_PREFIX}: ${where}`
  return `${TOOL_ROUND_NOTICE_PREFIX}: ${where} This is the last tool round in this stretch. Finish in this reply and do not start tool work you cannot finish. Leave the workspace consistent. The user can continue the turn if needed.`
}

function followClause(follow: number): string {
  if (follow === 0) return 'no further tool rounds may follow'
  if (follow === 1) return '1 further tool round may follow'
  return `${follow} further tool rounds may follow`
}

function normalizeMax(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return MAX_ROUNDS
  return Math.floor(value)
}

function normalizeRound(value: number | null | undefined, maxRounds: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  const index = Math.floor(value)
  return index >= maxRounds ? maxRounds - 1 : index
}
