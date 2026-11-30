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
import { AX_LIMITS, clipBlock, clipFailedPs } from './text'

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
    expect(result.output).toBe('! rp matched >1 (2) 1, 2')
    expect(await workspace.read('a.txt')).toBe('same\nsame\n')
  })

  it('lists the start line of every match', async () => {
    const lines = Array.from({ length: 90 }, (_, index) => (index === 3 || index === 17 || index === 89 ? 'same' : `L${index + 1}`))
    const workspace = new MemoryWorkspace({ 'a.txt': lines.join('\n') })
    const result = await runAx(['rp a.txt', 'same', '~', 'other', '.'].join('\n'), io(workspace))
    expect(result.output).toBe('! rp matched >1 (3) 4, 18, 90')

    const block = new MemoryWorkspace({ 'b.txt': 'a\nb\nc\nb\nc\n' })
    const spans = await runAx(['rp b.txt', 'b', 'c', '~', 'B', 'C', '.'].join('\n'), io(block))
    expect(spans.output).toBe('! rp matched >1 (2) 2, 4')

    const row = new MemoryWorkspace({ 'c.txt': 'aa aa\n' })
    const twice = await runAx(['rp c.txt', 'aa', '~', 'Z', '.'].join('\n'), io(row))
    expect(twice.output).toBe('! rp matched >1 (2) 1, 1')
    expect(await row.read('c.txt')).toBe('aa aa\n')
  })

  it('counts non-overlapping spans and stays quiet when only one matches', async () => {
    const once = new MemoryWorkspace({ 'a.txt': 'aaa\n' })
    const replaced = await runAx(['rp a.txt', 'aa', '~', 'Z', '.'].join('\n'), io(once))
    expect(replaced.ok).toBe(true)
    expect(replaced.output).toBe('ok a.txt')
    expect(await once.read('a.txt')).toBe('Za\n')

    const twice = new MemoryWorkspace({ 'a.txt': 'aaaa\n' })
    const ambiguous = await runAx(['rp a.txt', 'aa', '~', 'Z', '.'].join('\n'), io(twice))
    expect(ambiguous.output).toBe('! rp matched >1 (2) 1, 1')
    expect(await twice.read('a.txt')).toBe('aaaa\n')
  })

  it('keeps a short head and tail when many lines match', async () => {
    const dozen = new MemoryWorkspace({ 'a.txt': Array.from({ length: 12 }, () => 'same').join('\n') })
    const all = await runAx(['rp a.txt', 'same', '~', 'other', '.'].join('\n'), io(dozen))
    expect(all.output).toBe('! rp matched >1 (12) 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12')
    expect(all.output).not.toContain('# +')

    const more = new MemoryWorkspace({ 'a.txt': Array.from({ length: 13 }, () => 'same').join('\n') })
    const capped = await runAx(['rp a.txt', 'same', '~', 'other', '.'].join('\n'), io(more))
    expect(capped.output).toBe('! rp matched >1 (13) 1, 2, 3, 4, 5, 6, # +1, 8, 9, 10, 11, 12, 13')

    const sparseLines = Array.from({ length: 105 }, () => 'other')
    for (const line of [1, 2, 3, 4, 5, 6, 50, 100, 101, 102, 103, 104, 105]) sparseLines[line - 1] = 'same'
    const sparse = new MemoryWorkspace({ 'a.txt': sparseLines.join('\n') })
    const hidden = await runAx(['rp a.txt', 'same', '~', 'other', '.'].join('\n'), io(sparse))
    expect(hidden.output).toBe('! rp matched >1 (13) 1, 2, 3, 4, 5, 6, # +1, 100, 101, 102, 103, 104, 105')
    expect(hidden.output).not.toContain('omitted')
  })

  it('hints exact lines of the first old line and stays plain when that line is absent', async () => {
    const hinted = new MemoryWorkspace({
      'a.txt': ['alpha', 'keep me', 'beta', 'keep me', 'keep me please'].join('\n'),
    })
    const hit = await runAx(['rp a.txt', 'keep me', 'missing', '~', 'x', '.'].join('\n'), io(hinted))
    expect(hit.output).toBe('! rp no match (2) 2, 4')
    expect(await hinted.read('a.txt')).toContain('keep me please')

    const lead = new MemoryWorkspace({ 'a.txt': 'above\nkeep\nbelow\n' })
    const led = await runAx(['rp a.txt', '', 'keep', 'missing', '~', 'x', '.'].join('\n'), io(lead))
    expect(led.output).toBe('! rp no match (1) 2')

    const spaces = new MemoryWorkspace({ 'a.txt': '  keep\nkeep\n' })
    const spaced = await runAx(['rp a.txt', '  keep', 'tail', '~', 'x', '.'].join('\n'), io(spaces))
    expect(spaced.output).toBe('! rp no match (1) 1')

    const partial = new MemoryWorkspace({ 'a.txt': 'hello world\n' })
    const none = await runAx(['rp a.txt', 'hello', 'nope', '~', 'x', '.'].join('\n'), io(partial))
    expect(none.output).toBe('! rp no match')

    const absent = new MemoryWorkspace({ 'a.txt': 'alpha\nbeta\n' })
    const gone = await runAx(['rp a.txt', 'nope', '~', 'x', '.'].join('\n'), io(absent))
    expect(gone.output).toBe('! rp no match')

    const many = new MemoryWorkspace({ 'a.txt': Array.from({ length: 13 }, () => 'keep').join('\n') })
    const capped = await runAx(['rp a.txt', 'keep', 'missing', '~', 'x', '.'].join('\n'), io(many))
    expect(capped.output).toBe('! rp no match (13) 1, 2, 3, 4, 5, 6, # +1, 8, 9, 10, 11, 12, 13')
  })

  it('numbers a CRLF file the way cat would', async () => {
    const manyFile = new MemoryWorkspace({ 'a.txt': 'a\r\nb\r\nc\r\nb\r\nc\r\n' })
    const many = await runAx(['rp a.txt', 'b', 'c', '~', 'B', 'C', '.'].join('\n'), io(manyFile))
    expect(many.output).toBe('! rp matched >1 (2) 2, 4')
    expect(await manyFile.read('a.txt')).toBe('a\r\nb\r\nc\r\nb\r\nc\r\n')

    const hinted = new MemoryWorkspace({ 'a.txt': 'one\r\ntwo\r\nthree\r\n' })
    const miss = await runAx(['rp a.txt', 'two', 'missing', '~', 'x', '.'].join('\n'), io(hinted))
    expect(miss.output).toBe('! rp no match (1) 2')
    expect(await hinted.read('a.txt')).toBe('one\r\ntwo\r\nthree\r\n')

    const plain = new MemoryWorkspace({ 'a.txt': 'one\r\ntwo\r\n' })
    const none = await runAx(['rp a.txt', 'nope', '~', 'x', '.'].join('\n'), io(plain))
    expect(none.output).toBe('! rp no match')

    const quiet = new MemoryWorkspace({ 'a.txt': 'one\r\ntwo\r\nthree\r\n' })
    const ok = await runAx(['rp a.txt', 'two', '~', 'dos', '.'].join('\n'), io(quiet))
    expect(ok.output).toBe('ok a.txt')
    expect(await quiet.read('a.txt')).toBe('one\r\ndos\r\nthree\r\n')
  })

  it('stops the script after a failed rp and keeps earlier ok steps', async () => {
    const workspace = new MemoryWorkspace({ 'a.txt': 'same\nsame\n' })
    const result = await runAx(
      ['write b.txt', 'kept', '.', 'rp a.txt', 'same', '~', 'other', '.', 'write c.txt', 'nope', '.'].join('\n'),
      io(workspace),
    )
    expect(result.ok).toBe(false)
    expect(result.output).toBe('ok b.txt\n! rp matched >1 (2) 1, 2')
    expect(await workspace.read('b.txt')).toBe('kept\n')
    expect(await workspace.read('a.txt')).toBe('same\nsame\n')
    await expect(workspace.read('c.txt')).rejects.toThrow()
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

  it('prints a search that already fits, including exactly 40 hits', async () => {
    expect(AX_LIMITS.rg).toBe(40)
    const lines = Array.from({ length: 40 }, (_, index) => `hit ${index + 1}`)
    const workspace = new MemoryWorkspace({ 'a.txt': `${lines.join('\n')}\nother\n` })
    const before = workspace.snapshot()
    const result = await runAx('rg hit', io(workspace))
    expect(result.ok).toBe(true)
    expect(result.output).toBe(searchHits('a.txt', 1, 40))
    expect(result.output).not.toContain('# +')
    expect(result.output).not.toContain('# none')
    expect(workspace.snapshot()).toEqual(before)

    const wide = `hit ${'w'.repeat(AX_LIMITS.line)}`
    const clipped = await runAx('rg hit', io(new MemoryWorkspace({ 'w.txt': `${wide}\n` })))
    expect(clipped.output).toBe(`w.txt:1:hit ${'w'.repeat(AX_LIMITS.line - 4)}…`)
    expect(clipped.output).not.toContain('# +')
  })

  it('keeps the start and end when a search has more than 40 hits', async () => {
    const a = Array.from({ length: 30 }, (_, index) => `hit ${index + 1}`)
    const z = [...Array.from({ length: 10 }, (_, index) => `hit ${index + 31}`), 'hit FAIL last']
    const workspace = new MemoryWorkspace({ 'a.txt': `${a.join('\n')}\n`, 'z.txt': `${z.join('\n')}\n` })
    const before = workspace.snapshot()
    const result = await runAx('rg hit', io(workspace))
    const head = searchHits('a.txt', 1, 20)
    const tail = [searchHits('a.txt', 22, 30), searchHits('z.txt', 1, 10, (line) => `hit ${line + 30}`), 'z.txt:11:hit FAIL last'].join('\n')
    expect(result.ok).toBe(true)
    expect(result.output).toBe(`${head}\n# +1\n${tail}`)
    expect(result.output).not.toContain('a.txt:21:')
    expect(workspace.snapshot()).toEqual(before)

    const more = new MemoryWorkspace({ 'b.txt': Array.from({ length: 45 }, (_, index) => `hit ${index + 1}`).join('\n') })
    const omitted = await runAx('rg hit', io(more))
    expect(omitted.output).toBe(`${searchHits('b.txt', 1, 20)}\n# +5\n${searchHits('b.txt', 26, 45)}`)
    expect(omitted.output).not.toContain('b.txt:21:')
    expect(omitted.output).not.toContain('b.txt:25:')
  })

  it('reports skipped large files after a capped search', async () => {
    const lines = Array.from({ length: 41 }, (_, index) => `NEEDLE ${index + 1}`)
    const workspace = new MemoryWorkspace({
      'a.txt': `${lines.join('\n')}\n`,
      'bin.txt': 'NEEDLE\0hidden',
      'huge.txt': `${'y'.repeat(1_000_001)}NEEDLE`,
    })
    const before = workspace.snapshot()
    const result = await runAx('rg NEEDLE', io(workspace))
    expect(result.ok).toBe(true)
    expect(result.output).toBe(`${searchHits('a.txt', 1, 20, (line) => `NEEDLE ${line}`)}\n# +1\n${searchHits('a.txt', 22, 41, (line) => `NEEDLE ${line}`)}\n# skipped 1 large`)
    expect(result.output).not.toContain('huge.txt')
    expect(result.output).not.toContain('bin.txt')
    expect(result.output.endsWith('# skipped 1 large')).toBe(true)
    expect(workspace.snapshot()).toEqual(before)

    const exact = new MemoryWorkspace({
      'a.txt': Array.from({ length: 40 }, (_, index) => `NEEDLE ${index + 1}`).join('\n'),
      'huge.txt': 'y'.repeat(1_000_001),
    })
    const fitted = await runAx('rg NEEDLE', io(exact))
    expect(fitted.output).toBe(`${searchHits('a.txt', 1, 40, (line) => `NEEDLE ${line}`)}\n# skipped 1 large`)
    expect(fitted.output).not.toContain('# +')
  })

  it('keeps glob, path, and no-hit searches unchanged', async () => {
    const workspace = new MemoryWorkspace({
      'notes.txt': 'nope\n',
      'src/a.js': 'parseDuration\naxb\n',
      'src/b.js': 'other\n',
      'src/bin.js': 'parseDuration\0nope',
      'tests/a.test.js': 'parseDuration\r\n',
      't.txt': 'a.b\naxb\nhit hit\n',
    })
    const before = workspace.snapshot()
    const globbed = await runAx('rg parseDuration **/*.js', io(workspace))
    expect(globbed.ok).toBe(true)
    expect(globbed.output).toBe('src/a.js:1:parseDuration\ntests/a.test.js:1:parseDuration')
    expect(globbed.output).not.toContain('bin.js')
    expect(globbed.output).not.toContain('# +')

    const nested = await runAx('rg parseDuration src', io(workspace))
    expect(nested.output).toBe('src/a.js:1:parseDuration')

    const one = await runAx('rg parseDuration src/a.js', io(workspace))
    expect(one.output).toBe('src/a.js:1:parseDuration')

    const regex = await runAx('rg /^parse/ src/a.js', io(workspace))
    expect(regex.output).toBe('src/a.js:1:parseDuration')

    const literal = await runAx('rg a.b t.txt', io(workspace))
    expect(literal.output).toBe('t.txt:1:a.b')

    const sameLine = await runAx('rg hit t.txt', io(workspace))
    expect(sameLine.output).toBe('t.txt:3:hit hit')

    const none = await runAx('rg missing', io(workspace))
    expect(none.ok).toBe(true)
    expect(none.output).toBe('# none')

    const absent = await runAx('rg hit missing-dir', io(workspace))
    expect(absent.ok).toBe(false)
    expect(absent.output).toBe('! not found missing-dir')
    expect(workspace.snapshot()).toEqual(before)

    const onlyLarge = new MemoryWorkspace({ 'huge.txt': 'y'.repeat(1_000_001) })
    const skipped = await runAx('rg NEEDLE', io(onlyLarge))
    expect(skipped.output).toBe('# none\n# skipped 1 large')
  })

  it('caps a long read', async () => {
    expect(AX_LIMITS.cat).toBe(160)
    const wide = 'w'.repeat(AX_LIMITS.line + 20)
    const lines = Array.from({ length: 400 }, (_, index) => (index === 399 ? wide : `line ${index + 1}`))
    const workspace = new MemoryWorkspace({ 'long.txt': `${lines.join('\n')}\n` })
    const result = await runAx('cat long.txt', io(workspace))
    const tailText = (line: number) => (line === 400 ? `${'w'.repeat(AX_LIMITS.line)}…` : `line ${line}`)
    expect(result.ok).toBe(true)
    expect(result.output).toBe(`@ long.txt 1:80,321:400/400\n${numbered(1, 80)}\n# +240\n${numbered(321, 400, tailText)}`)
    expect(result.output).not.toContain('# +truncated')
    expect(result.output).not.toContain('w'.repeat(AX_LIMITS.line + 1))
  })

  it('clips an explicit range without lines outside it', async () => {
    const workspace = new MemoryWorkspace({ 'long.txt': fileOf(400) })
    const result = await runAx('cat long.txt 10:200', io(workspace))
    expect(result.ok).toBe(true)
    expect(result.output).toBe(`@ long.txt 10:89,121:200/400\n${numbered(10, 89)}\n# +31\n${numbered(121, 200)}`)
    expect(result.output).not.toContain('\n9|')
    expect(result.output).not.toContain('\n90|')
    expect(result.output).not.toContain('\n201|')
  })

  it('prints a range that already fits', async () => {
    const workspace = new MemoryWorkspace({ 'long.txt': fileOf(400), 'fit.txt': fileOf(160) })
    const slice = await runAx('cat long.txt 10:20', io(workspace))
    expect(slice.ok).toBe(true)
    expect(slice.output).toBe(`@ long.txt 10:20/400\n${numbered(10, 20)}`)
    const exact = await runAx('cat long.txt 1:160', io(workspace))
    expect(exact.output).toBe(`@ long.txt 1:160/400\n${numbered(1, 160)}`)
    const whole = await runAx('cat fit.txt', io(workspace))
    expect(whole.output).toBe(`@ fit.txt 1:160/160\n${numbered(1, 160)}`)
    expect(slice.output).not.toContain('# +')
    expect(exact.output).not.toContain('# +')
    expect(whole.output).not.toContain('# +')
  })

  it('keeps both ends of a file just over the cap', async () => {
    const workspace = new MemoryWorkspace({ 'over.txt': fileOf(161) })
    const result = await runAx('cat over.txt', io(workspace))
    expect(result.ok).toBe(true)
    expect(result.output).toBe(`@ over.txt 1:80,82:161/161\n${numbered(1, 80)}\n# +1\n${numbered(82, 161)}`)
    expect(result.output).not.toContain('\n81|')
  })

  it('clips a range that starts after line 1', async () => {
    const workspace = new MemoryWorkspace({ 'long.txt': fileOf(400) })
    const result = await runAx('cat long.txt 2:400', io(workspace))
    expect(result.ok).toBe(true)
    expect(result.output).toBe(`@ long.txt 2:81,321:400/400\n${numbered(2, 81)}\n# +239\n${numbered(321, 400)}`)
    expect(result.output).not.toContain('\n1|')
    expect(result.output).not.toContain('\n82|')
  })

  it('leaves binary, empty, and past-the-end cat results unchanged', async () => {
    const workspace = new MemoryWorkspace({ 'bin.txt': 'a\0b', 'empty.txt': '', 'short.txt': 'a\nb\nc\n' })
    const binary = await runAx('cat bin.txt', io(workspace))
    expect(binary.ok).toBe(false)
    expect(binary.output).toBe('! binary bin.txt')
    const empty = await runAx('cat empty.txt', io(workspace))
    expect(empty.ok).toBe(true)
    expect(empty.output).toBe('@ empty.txt 0L')
    const eof = await runAx('cat short.txt 4', io(workspace))
    expect(eof.ok).toBe(false)
    expect(eof.output).toBe('! eof short.txt 3L')
    const clamped = await runAx('cat short.txt 2:9', io(workspace))
    expect(clamped.output).toBe('@ short.txt 2:3/3\n2|b\n3|c')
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

  it('keeps a passing ps on head and tail when the middle says error', async () => {
    const lines = Array.from({ length: 90 }, (_, index) => (index === 40 ? 'ERROR: ignored on success' : `L${index}`))
    const output = lines.join('\n')
    const workspace = new MemoryWorkspace({})
    const hooked = {
      ...io(workspace),
      exec: async () => ({ code: 0, output }),
    }
    const clipped = clipBlock(output, AX_LIMITS.psLines, AX_LIMITS.psChars)
    const result = await runAx('ps npm test', hooked)
    expect(clipped).not.toContain('ERROR')
    expect(result.ok).toBe(true)
    expect(result.output).toBe(clipped)
  })

  it('keeps a mid-log failure from a failed ps and reports the exit code', async () => {
    const lines = Array.from({ length: 90 }, (_, index) => `L${index}`)
    lines[38] = 'src/app.test.ts:12:1'
    lines[40] = 'AssertionError: expected 1 to be 2'
    const output = lines.join('\r\n')
    const workspace = new MemoryWorkspace({})
    const hooked = {
      ...io(workspace),
      exec: async () => ({ code: 3, output }),
    }
    const clipped = clipFailedPs(output, AX_LIMITS.psLines, AX_LIMITS.psChars)
    const result = await runAx('ps npm test', hooked)
    expect(clipBlock(output, AX_LIMITS.psLines, AX_LIMITS.psChars)).not.toContain('AssertionError')
    expect(clipped).toContain('src/app.test.ts:12:1')
    expect(clipped).toContain('AssertionError: expected 1 to be 2')
    expect(clipped).not.toContain('\r')
    expect(result.ok).toBe(false)
    expect(result.output).toBe(`! ${clipped}\nexit 3`)
  })

  it('returns a failed ps log that already fits', async () => {
    const workspace = new MemoryWorkspace({})
    const hooked = {
      ...io(workspace),
      exec: async () => ({ code: 4, output: 'AssertionError: x\r\n' }),
    }
    const result = await runAx('ps npm test', hooked)
    expect(result.ok).toBe(false)
    expect(result.output).toBe('! AssertionError: x\nexit 4')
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

  it('keeps a thrown timeout as the ps result', async () => {
    const workspace = new MemoryWorkspace({})
    const asString = {
      ...io(workspace),
      exec: async () => {
        throw 'timeout'
      },
    }
    expect((await runAx('ps npm test', asString)).output).toBe('! timeout')
    const withOutput = {
      ...io(workspace),
      exec: async () => {
        throw 'timeout\npartial'
      },
    }
    const kept = await runAx('ps npm test', withOutput)
    expect(kept.ok).toBe(false)
    expect(kept.output).toBe('! timeout\npartial')
    const asError = {
      ...io(workspace),
      exec: async () => {
        throw new Error('timeout\npartial')
      },
    }
    expect((await runAx('ps cargo test', asError)).output).toBe('! timeout\npartial')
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

function searchHits(path: string, from: number, to: number, textAt: (line: number) => string = (line) => `hit ${line}`): string {
  const rows: string[] = []
  for (let line = from; line <= to; line += 1) rows.push(`${path}:${line}:${textAt(line)}`)
  return rows.join('\n')
}

function fileOf(count: number): string {
  return `${Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')}\n`
}

function numbered(from: number, to: number, textAt: (line: number) => string = (line) => `line ${line}`): string {
  const rows: string[] = []
  for (let line = from; line <= to; line += 1) rows.push(`${line}|${textAt(line)}`)
  return rows.join('\n')
}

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
