/** The editor keeps this much width. Side panes shrink to fit; they do not cover it. */
export const STAGE_MIN = 280

export type PaneInput = {
  viewport: number
  sidebarOpen: boolean
  agentOpen: boolean
  sidebarWidth: number
  agentWidth: number
}

export function fitPanes(input: PaneInput): { sidebar: number; agent: number } {
  const sidebar = input.sidebarOpen ? Math.max(0, input.sidebarWidth) : 0
  const agent = input.agentOpen ? Math.max(0, input.agentWidth) : 0
  const drag = (input.sidebarOpen ? 4 : 0) + (input.agentOpen ? 4 : 0)
  const available = Math.max(0, input.viewport - drag)
  if (sidebar + agent + STAGE_MIN <= available) return { sidebar, agent }
  const room = Math.max(0, available - STAGE_MIN)
  const used = sidebar + agent
  if (used === 0) return { sidebar: 0, agent: 0 }
  const scale = room / used
  return { sidebar: Math.floor(sidebar * scale), agent: Math.floor(agent * scale) }
}
