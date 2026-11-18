import { describe, expect, it } from 'vitest'
import { AX_HELP } from '../ax/help'
import { FRONTEND_TOKENS, rewriteSystem, systemPrompt, wantsFrontend } from './prompt'

describe('system prompt', () => {
  const prompt = systemPrompt()

  it('keeps the role, the Ax rules, and the grammar in named sections', () => {
    expect(prompt).toContain('# Role')
    expect(prompt).toContain('# Tools')
    expect(prompt).toContain('# Working')
    expect(prompt).toContain('# Context')
    expect(prompt).toContain('# Ax')
    expect(prompt).toContain(AX_HELP)
    expect(prompt).toContain('ok')
    expect(prompt).toContain('rp')
    expect(prompt).toContain('Do not weaken or delete a test')
    expect(prompt).toContain('starts with !')
    expect(prompt).toContain('No <lines> or </lines>')
  })

  it('stays short until the user is building UI', () => {
    expect(prompt).not.toContain('# Interface')
    expect(prompt).not.toContain(FRONTEND_TOKENS)
    expect(prompt.length).toBeLessThan(2600)
  })

  it('adds a read-only rule without the interface section', () => {
    const quiet = systemPrompt('readonly')
    expect(quiet.startsWith(prompt)).toBe(true)
    expect(quiet).toContain('# Read only')
    expect(quiet).toContain('Do not write')
    expect(quiet).not.toContain('# Interface')
    expect(quiet).not.toContain(FRONTEND_TOKENS)
    expect(quiet.length).toBeLessThan(3200)
  })

  it('adds design rules only in frontend mode', () => {
    const visual = systemPrompt('frontend')
    expect(visual.startsWith(prompt)).toBe(true)
    expect(visual).toContain('# Interface')
    expect(visual).toContain('4.5:1')
    expect(visual).toContain('4, 8, 12, 16, 24, 32, 48, 64')
    expect(visual).toContain('720px')
    expect(visual).toContain('prefers-reduced-motion')
    expect(visual).toContain('not Inter')
    expect(visual).toContain(FRONTEND_TOKENS)
    expect(visual.length).toBeLessThan(5200)
  })
})

describe('wantsFrontend', () => {
  it('notices a request to build UI', () => {
    expect(wantsFrontend('做一个登录页面')).toBe(true)
    expect(wantsFrontend('build a landing page for the duration tool')).toBe(true)
    expect(wantsFrontend('设计这个仪表盘的布局')).toBe(true)
    expect(wantsFrontend('the dashboard needs a real stylesheet')).toBe(true)
  })

  it('leaves ordinary code work on the short prompt', () => {
    expect(wantsFrontend('让 tests/duration.test.js 通过。只改 src/duration.js')).toBe(false)
    expect(wantsFrontend('解释 parseDuration 现在为什么拒绝 1.5h')).toBe(false)
    expect(wantsFrontend('add a null check in src/duration.js')).toBe(false)
    expect(wantsFrontend('fix the css parser bug')).toBe(false)
  })
})

describe('rewrite prompt', () => {
  it('stays a pure replacement for ordinary code', () => {
    const text = rewriteSystem('src/duration.js', 'make it 1')
    expect(text).toContain('only the replacement')
    expect(text).not.toContain('visible UI')
  })

  it('asks for visual care on a page without allowing a new framework', () => {
    const text = rewriteSystem('index.html', 'tighten the header')
    expect(text).toContain('only the replacement')
    expect(text).toContain('contrast')
    expect(text).toContain('Do not restyle unrelated logic')
  })
})
