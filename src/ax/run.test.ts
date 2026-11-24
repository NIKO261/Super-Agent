import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { MemoryWorkspace } from '../workspace/memory'
import { sampleFiles } from '../workspace/sample'
import { AX_HELP } from './help'
import { completeLine } from './complete'
import { runAx } from './run'
import { AX_LIMITS, clipBlock } from './text'

const exec = promisify(execFile)

function io(workspace: MemoryWorkspace) {
  return {
    list: (dir: string) => workspace.list(dir),
    listAll: () => workspace.listAll(),
    read: (path: string) => workspace.read(path),
    write: (path: string, content: string) => workspace.write(path, content),
    remove: (path: string) => workspace.remove(path),
    rename: (from: string, to: string) => workspace.rename(from, to),
    mkdir: (path: string) => workspace.mkdir(path),
    exec: (command: string, signal: AbortSignal) => workspace.exec(command, signal),
  }
}

describe('ax', () => {
  it('keeps the manual short', () => {
    expect(AX_HELP.length).toBeLessThan(320)
    expect(AX_HELP).toContain('rp path')
    expect(AX_HELP).not.toContain('PowerShell prints')
    expect(AX_HELP).not.toContain('<lines>')
  })

  it('lists and slices without decoration', async () => {
    const workspace = new MemoryWorkspace(sampleFiles)
    const listed = await runAx('ls', io(workspace))
    expect(listed.ok).toBe(true)
    expect(listed.output).toContain('d src')
    expect(listed.output).not.toContain('Directory')
    const sliced = await runAx('cat src/duration.js 10:13', io(workspace))
    expect(sliced.output.startsWith('@ src/duration.js 10:13/')).toBe(true)
    expect(sliced.output).toContain('10|export function parseDuration')
  })

  it('replaces once and does not echo the file', async () => {
    const workspace = new MemoryWorkspace(sampleFiles)
    const result = await runAx(
      ['rp src/duration.js', '  return value * UNIT_MS[unit]', '~', '  return value * UNIT_MS[unit] + 0', '.'].join('\n'),
      io(workspace),
    )
    expect(result.output).toBe('ok src/duration.js')
    expect(result.output).not.toContain('parseDuration')
    expect(await workspace.read('src/duration.js')).toContain('UNIT_MS[unit] + 0')
  })

  it('stops when a replace is ambiguous', async () => {
    const workspace = new MemoryWorkspace({ 'a.txt': 'same\nsame\n' })
    const result = await runAx(['rp a.txt', 'same', '~', 'other', '.'].join('\n'), io(workspace))
    expect(result.ok).toBe(false)
    expect(result.output).toContain('rp matched >1')
  })

  it('rejects paths that leave the workspace', async () => {
    const workspace = new MemoryWorkspace(sampleFiles)
    const result = await runAx('cat ../package.json', io(workspace))
    expect(result.ok).toBe(false)
    expect(result.output).toContain('escapes workspace')
  })

  it('shares cwd inside one script and resets on the next call', async () => {
    const workspace = new MemoryWorkspace(sampleFiles)
    const first = await runAx('cd src\ncat duration.js 1:1', io(workspace))
    expect(first.ok).toBe(true)
    expect(first.output).toContain('@ src/duration.js 1:1/')
    expect(first.cwd).toBe('src')
    const second = await runAx('cat duration.js 1:1', io(workspace))
    expect(second.ok).toBe(false)
  })

  it('searches literals and globs', async () => {
    const workspace = new MemoryWorkspace(sampleFiles)
    const hits = await runAx('rg parseDuration src', io(workspace))
    expect(hits.output).toContain('src/duration.js:')
    const files = await runAx('ls **/*.test.js', io(workspace))
    expect(files.output).toContain('f tests/duration.test.js')
    expect(files.output).not.toContain('duration.js ')
  })

  it('searches past 200kb and says when a file was too large', async () => {
    const workspace = new MemoryWorkspace({
      'mid.txt': `${'x'.repeat(250_000)}NEEDLE`,
      'huge.txt': `${'y'.repeat(1_000_001)}NEEDLE`,
    })
    const result = await runAx('rg NEEDLE', io(workspace))
    expect(result.output).toContain('mid.txt:1:')
    expect(result.output).not.toContain('huge.txt:1:')
    expect(result.output).toContain('# skipped 1 large')
  })

  it('caps a long read', async () => {
    const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join('\n')
    const workspace = new MemoryWorkspace({ 'long.txt': `${lines}\n` })
    const result = await runAx('cat long.txt', io(workspace))
    expect(result.output).toContain('@ long.txt 1:160/400')
    expect(result.output).toContain('# +240')
  })

  it('reports how many tree entries the cap left out', async () => {
    const previous = AX_LIMITS.tree
    AX_LIMITS.tree = 2
    try {
      const workspace = new MemoryWorkspace({
        'a/b/c.txt': 'ccc',
        'a/a.txt': 'aa',
        'e/f.txt': 'ffff',
        'd.txt': 'd',
      })
      const deep = await runAx('tree 3', io(workspace))
      expect(deep.ok).toBe(true)
      expect(deep.output).toBe(['d a', '  d a/b', '# +5'].join('\n'))
      const shallow = await runAx('tree 2', io(workspace))
      expect(shallow.ok).toBe(true)
      expect(shallow.output).toBe(['d a', '  d a/b', '# +4'].join('\n'))
    } finally {
      AX_LIMITS.tree = previous
    }
    expect(AX_LIMITS.tree).toBe(200)
  })

  it('prints a full tree with no omission line', async () => {
    const workspace = new MemoryWorkspace({
      'a/b/c.txt': 'ccc',
      'a/a.txt': 'aa',
      'e/f.txt': 'ffff',
      'd.txt': 'd',
    })
    const full = await runAx('tree 3', io(workspace))
    expect(full.ok).toBe(true)
    expect(full.output).toBe(
      ['d a', '  d a/b', '    f a/b/c.txt 3', '  f a/a.txt 2', 'd e', '  f e/f.txt 4', 'f d.txt 1'].join('\n'),
    )
    const atDepth = await runAx('tree 1', io(workspace))
    expect(atDepth.ok).toBe(true)
    expect(atDepth.output).toBe(['d a', 'd e', 'f d.txt 1'].join('\n'))
    const empty = await runAx('tree', io(new MemoryWorkspace({})))
    expect(empty.ok).toBe(true)
    expect(empty.output).toBe('# empty')
  })

  it('fixes lumen with one script', async () => {
    const before = await passes(sampleFiles)
    expect(before).toBe(false)
    const workspace = new MemoryWorkspace(sampleFiles)
    const old = [
      '  const match = text.match(/^(\\d+)(ms|s|m|h|d|w)$/)',
      '  if (!match) throw new Error(`invalid duration: ${input}`)',
      '  const value = Number(match[1])',
      '  const unit = match[2]',
      '  return value * UNIT_MS[unit]',
    ].join('\n')
    expect(sampleFiles['src/duration.js']).toContain(old)
    const next = [
      '  const re = /(\\d+(?:\\.\\d+)?)(ms|s|m|h|d|w)/g',
      '  let total = 0',
      '  let matched = 0',
      '  for (const match of text.matchAll(re)) {',
      '    total += Number(match[1]) * UNIT_MS[match[2]]',
      '    matched += match[0].length',
      '  }',
      "  const compact = text.replace(/\\s+/g, '')",
      '  if (matched === 0 || matched !== compact.length) {',
      '    throw new Error(`invalid duration: ${input}`)',
      '  }',
      '  return total',
    ].join('\n')
    const script = `rp src/duration.js\n${old}\n~\n${next}\n.`
    const result = await runAx(script, io(workspace))
    expect(result.ok).toBe(true)
    expect(result.output).toBe('ok src/duration.js')
    expect(await passes(workspace.snapshot())).toBe(true)
  })

  it('returns a ps log that fits, with the same newline folding', async () => {
    const workspace = new MemoryWorkspace({})
    const hooked = {
      ...io(workspace),
      exec: async () => ({ code: 0, output: 'built\r\n' }),
    }
    const result = await runAx('ps npm test', hooked)
    expect(result.ok).toBe(true)
    expect(result.output).toBe('built')
  })

  it('reports a failed ps with no output as just the exit code', async () => {
    const workspace = new MemoryWorkspace({})
    const hooked = {
      ...io(workspace),
      exec: async () => ({ code: 1, output: '\r\n' }),
    }
    const result = await runAx('ps npm test', hooked)
    expect(result.ok).toBe(false)
    expect(result.output).toBe('! exit 1')
  })

  it('keeps the end of a failed ps log and still reports the exit code', async () => {
    const lines = Array.from({ length: 90 }, (_, index) => (index === 89 ? 'FAIL 1' : `L${index}`))
    const output = lines.join('\n')
    const workspace = new MemoryWorkspace({})
    const hooked = {
      ...io(workspace),
      exec: async () => ({ code: 2, output }),
    }
    const clipped = clipBlock(output, AX_LIMITS.psLines, AX_LIMITS.psChars)
    const result = await runAx('ps npm test', hooked)
    expect(clipped.startsWith('L0\n')).toBe(true)
    expect(clipped.endsWith('FAIL 1')).toBe(true)
    expect(clipped).toContain('# +')
    expect(clipped).not.toContain('# +truncated')
    expect(result.ok).toBe(false)
    expect(result.output).toBe(`! ${clipped}\nexit 2`)
  })

  it('aborts an in-flight ps and does not run the rest of the script', async () => {
    const workspace = new MemoryWorkspace({})
    const controller = new AbortController()
    const hooked = {
      ...io(workspace),
      exec: (_command: string, signal: AbortSignal) =>
        new Promise<{ code: number; output: string }>((resolve) => {
          if (signal.aborted) {
            resolve({ code: 1, output: 'aborted' })
            return
          }
          signal.addEventListener('abort', () => resolve({ code: 1, output: 'aborted' }), { once: true })
          controller.abort()
        }),
    }
    const result = await runAx(['ps sleep 30', 'write a.txt', 'nope', '.'].join('\n'), hooked, '', controller.signal)
    expect(result.ok).toBe(false)
    expect(result.output).toContain('aborted')
    expect(result.output).not.toContain('ok a.txt')
    await expect(workspace.read('a.txt')).rejects.toThrow()
  })
})

describe('complete', () => {
  it('fills the only match and shares a prefix', () => {
    const paths = ['src/duration.js', 'src/index.js', 'tests/duration.test.js']
    expect(completeLine('cat src/dur', paths).line).toBe('cat src/duration.js ')
    expect(completeLine('cat src/', paths).line).toBe('cat src/')
    expect(completeLine('cat src/', paths).matches.length).toBe(2)
  })
})

async function passes(files: Record<string, string>): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), 'lumen-'))
  try {
    for (const [path, content] of Object.entries(files)) {
      const full = join(dir, path)
      await mkdir(join(full, '..'), { recursive: true })
      await writeFile(full, content)
    }
    try {
      await exec(process.execPath, ['--test'], { cwd: dir })
      return true
    } catch {
      return false
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
