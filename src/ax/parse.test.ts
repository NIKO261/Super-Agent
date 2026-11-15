import { describe, expect, it } from 'vitest'
import { MemoryWorkspace } from '../workspace/memory'
import { ioFor } from '../test/helpers'
import { parseAx } from './parse'
import { runAx } from './run'

describe('write body', () => {
  it('accepts the <lines> wrapper models copy from the old manual', async () => {
    const workspace = new MemoryWorkspace({})
    const script = ['write src/duration.js', '<lines>', 'const UNIT_MS = { ms: 1 }', '</lines>'].join('\n')
    const result = await runAx(script, ioFor(workspace))
    expect(result.ok).toBe(true)
    expect(await workspace.read('src/duration.js')).toBe('const UNIT_MS = { ms: 1 }\n')
  })

  it('keeps those lines when the script is closed with a period', () => {
    const script = ['write page.html', '<lines>', 'keep', '</lines>', '.'].join('\n')
    const [statement] = parseAx(script)
    expect(statement).toMatchObject({ op: 'write', content: '<lines>\nkeep\n</lines>\n' })
  })

  it('names a stray </lines> instead of calling it an unknown command', async () => {
    const result = await runAx('</lines>', ioFor(new MemoryWorkspace({})))
    expect(result.ok).toBe(false)
    expect(result.output).toContain('is not a command')
    expect(result.output).toContain('only .')
  })

  it('tells an unclosed write that still uses the tag how to finish', async () => {
    const result = await runAx(['write a.txt', '<lines>', 'hi'].join('\n'), ioFor(new MemoryWorkspace({})))
    expect(result.output).toContain('unclosed write')
    expect(result.output).toContain('only .')
  })
})
