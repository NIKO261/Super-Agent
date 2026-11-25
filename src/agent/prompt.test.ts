import { describe, expect, it } from 'vitest'
import { AX_HELP } from '../ax/help'
import { FRONTEND_TOKENS, rewriteSystem, systemPrompt, wantsFrontend } from './prompt'

describe('system prompt', () => {
  const prompt = systemPrompt()

  it('keeps the sections and the Ax rules a missed edit depends on', () => {
    expect(prompt).toContain('# Role')
    expect(prompt).toContain('# Tools')
    expect(prompt).toContain('# Working')
    expect(prompt).toContain('# Context')
    expect(prompt).toContain('# Ax')
    expect(prompt.endsWith(AX_HELP)).toBe(true)
    expect(prompt).toContain('12|text')
    expect(prompt).toContain('not file text')
    expect(prompt).toContain('No <lines> or </lines>')
    expect(prompt).toContain('starts with !')
    expect(prompt).toContain('earlier ok steps did')
    expect(prompt).toContain('Do not invent paths or commands')
    expect(prompt).toContain('not a markdown fence')
    expect(prompt).toContain('Do not weaken or delete a test')
    expect(prompt).toContain('Do not write secrets')
    expect(prompt).toContain('Do not reply with only a plan')
    expect(prompt).toContain('head and a tail')
    expect(prompt).toContain('# +N mid-body omits N lines')
    expect(prompt).toContain('12|text is a line number, not file text')
    expect(prompt).not.toContain('200L')
    expect(prompt).not.toContain('has no body')
    expect(prompt).toContain('# +N mid-output omits N lines')
    expect(prompt).toContain('# +N mid-log omits N chars')
    expect(prompt).toContain('Failed: keep gap error.')
    expect(prompt).toContain('the error lists the count and line numbers')
    expect(prompt).toContain('tighten the old span or cat that slice')
    expect(prompt).not.toContain('omitted')
  })

  it('stays short until the user is building UI', () => {
    expect(prompt).not.toContain('# Interface')
    expect(prompt).not.toContain('# Read only')
    expect(prompt).not.toContain(FRONTEND_TOKENS)
    expect(prompt.length).toBeLessThan(2550)
  })

  it('adds a read-only rule that wins, without the interface section', () => {
    const quiet = systemPrompt('readonly')
    expect(quiet.startsWith(prompt)).toBe(true)
    expect(quiet).toContain('# Read only')
    expect(quiet).toContain('wins over')
    expect(quiet).toContain('Do not use write, rp, rm, mv, cp, mkdir')
    expect(quiet).toContain('Do not claim a file changed.')
    expect(quiet.endsWith('Do not claim a file changed.')).toBe(true)
    expect(quiet).not.toContain('# Interface')
    expect(quiet).not.toContain(FRONTEND_TOKENS)
    expect(quiet.length).toBeLessThan(3050)
  })

  it('adds design rules only in frontend mode', () => {
    const visual = systemPrompt('frontend')
    expect(visual.startsWith(prompt)).toBe(true)
    expect(visual).toContain('# Interface')
    expect(visual).toContain('Match styles the repo already has')
    expect(visual).toContain('The rules below apply only when the page has none')
    expect(visual).toContain('4.5:1')
    expect(visual).toContain('4, 8, 12, 16, 24, 32, 48, 64')
    expect(visual).toContain('720px')
    expect(visual).toContain('prefers-reduced-motion')
    expect(visual).toContain('not Inter')
    expect(visual).toContain('three identical cards')
    expect(visual).toContain(FRONTEND_TOKENS)
    expect(visual.endsWith(FRONTEND_TOKENS)).toBe(true)
    expect(visual).not.toContain('# Read only')
    expect(visual.length).toBeLessThan(4600)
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
    expect(text).toContain('Change only what the instruction asks')
    expect(text).not.toContain('visible UI')
  })

  it('asks for visual care on a page without allowing a new framework', () => {
    const text = rewriteSystem('index.html', 'tighten the header')
    expect(text).toContain('only the replacement')
    expect(text).toContain('contrast')
    expect(text).toContain('Do not restyle unrelated logic')
  })
})
