import { emptyReport } from './report'

/** One content search at a time. A new query or a closed panel aborts the previous run. */
export function createSearchSession() {
  let current: AbortController | null = null
  let generation = 0
  return {
    start<T extends { cancelled: boolean }>(run: (signal: AbortSignal) => Promise<T>): Promise<T & { stale: boolean }> {
      current?.abort()
      const controller = new AbortController()
      current = controller
      const ticket = ++generation
      return run(controller.signal).then(
        (result) => {
          const stale = ticket !== generation || controller.signal.aborted
          return { ...result, stale, cancelled: stale || result.cancelled }
        },
        (error: unknown) => {
          const stale = ticket !== generation || controller.signal.aborted
          const message = error instanceof Error ? error.message : '搜索没有完成'
          const failed = { ...emptyReport(), failed: message.slice(0, 180), cancelled: stale, stale }
          return failed as unknown as T & { stale: boolean }
        },
      )
    },
    cancel() {
      generation += 1
      current?.abort()
      current = null
    },
  }
}
