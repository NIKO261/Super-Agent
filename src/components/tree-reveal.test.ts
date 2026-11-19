import { describe, expect, it, vi } from 'vitest'
import { revealTreeRow } from './tree-reveal'

function row(path: string) {
  return {
    getAttribute: (name: string) => (name === 'data-tree-path' ? path : null),
    scrollIntoView: vi.fn(),
  }
}

describe('sidebar tree scroll', () => {
  it('scrolls the matching row with nearest, and leaves the others', () => {
    const rows = [row('src'), row('src/foo/bar.js'), row('src/foo')]
    const scrolled = revealTreeRow({ querySelectorAll: () => rows }, 'src/foo/bar.js')
    expect(scrolled).toBe(true)
    expect(rows[1]?.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
    expect(rows[0]?.scrollIntoView).not.toHaveBeenCalled()
    expect(rows[2]?.scrollIntoView).not.toHaveBeenCalled()
  })

  it('matches the path text, including a quote', () => {
    const quoted = row('src/a"b.js')
    expect(revealTreeRow({ querySelectorAll: () => [quoted] }, 'src/a"b.js')).toBe(true)
    expect(quoted.scrollIntoView).toHaveBeenCalledOnce()
  })

  it('does nothing when the row is not in the tree', () => {
    const only = row('src')
    expect(revealTreeRow({ querySelectorAll: () => [only] }, 'missing.js')).toBe(false)
    expect(only.scrollIntoView).not.toHaveBeenCalled()
  })
})
