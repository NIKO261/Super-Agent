import { describe, expect, it } from 'vitest'
import { editorSurface } from './surface'

describe('editor surface', () => {
  it('shows the file, not the welcome, whenever a tab is active', () => {
    expect(editorSurface('tests/duration.test.js', false)).toBe('editor')
  })

  it('shows the welcome only with no file and no diff', () => {
    expect(editorSurface(null, false)).toBe('welcome')
  })

  it('shows a diff instead of either', () => {
    expect(editorSurface('src/duration.js', true)).toBe('diff')
    expect(editorSurface(null, true)).toBe('diff')
  })
})
