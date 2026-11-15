import { describe, expect, it } from 'vitest'
import { STAGE_MIN, fitPanes } from './panes'

const stored = { sidebarWidth: 248, agentWidth: 400 }

describe('pane layout', () => {
  it('keeps the chosen widths on a wide window', () => {
    expect(fitPanes({ viewport: 1600, sidebarOpen: true, agentOpen: true, ...stored })).toEqual({ sidebar: 248, agent: 400 })
  })

  it('shrinks both panes so the editor stays visible in a narrow window', () => {
    const fitted = fitPanes({ viewport: 900, sidebarOpen: true, agentOpen: true, ...stored })
    expect(fitted.sidebar).toBeGreaterThan(0)
    expect(fitted.agent).toBeGreaterThan(0)
    expect(fitted.sidebar + fitted.agent + STAGE_MIN).toBeLessThanOrEqual(900)
    expect(fitted.sidebar).toBeLessThan(stored.sidebarWidth)
  })

  it('gives a closed pane no width and restores it when opened again', () => {
    const closed = fitPanes({ viewport: 1600, sidebarOpen: false, agentOpen: false, ...stored })
    expect(closed).toEqual({ sidebar: 0, agent: 0 })
    const again = fitPanes({ viewport: 1600, sidebarOpen: true, agentOpen: true, ...stored })
    expect(again).toEqual({ sidebar: 248, agent: 400 })
  })

  it('keeps the stage when the window is narrower than the minimum', () => {
    const fitted = fitPanes({ viewport: 200, sidebarOpen: true, agentOpen: true, ...stored })
    expect(fitted).toEqual({ sidebar: 0, agent: 0 })
  })
})
