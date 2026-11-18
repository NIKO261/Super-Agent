import { describe, expect, it } from 'vitest'
import { MemoryWorkspace } from '../workspace/memory'
import type { ContentQuery } from '../workspace/types'
import { compileQuery } from './match'
import { searchProject } from './project'
import { emptyReport, fileListNote, previewParts, searchStatus, clipLine, SEARCH_LIMITS } from './report'
import { FILE_INDEX_LIMIT } from './skip'
import { scanFiles } from './scan'
import { selectionForMatch } from './open'
import { createSearchSession } from './session'

const query = { text: 'needle', caseSensitive: false, wholeWord: false, regex: false }

describe('find in files matching', () => {
  it('matches case, whole word, regex, and several hits on one line', () => {
    const plain = compileQuery(query)
    expect('error' in plain).toBe(false)
    if ('error' in plain) return
    expect(plain.find('a Needle b')).toEqual([{ column: 3, length: 6 }])
    expect(plain.find('aa aa')).toEqual([])

    const sensitive = compileQuery({ text: 'Needle', caseSensitive: true, wholeWord: false, regex: false })
    if ('error' in sensitive) throw new Error(sensitive.error)
    expect(sensitive.find('needle')).toEqual([])
    expect(sensitive.find('Needle')).toEqual([{ column: 1, length: 6 }])

    const word = compileQuery({ text: 'needle', caseSensitive: false, wholeWord: true, regex: false })
    if ('error' in word) throw new Error(word.error)
    expect(word.find('a needle.')).toEqual([{ column: 3, length: 6 }])
    expect(word.find('needlepoint')).toEqual([])
    expect(word.find('the_needle')).toEqual([])

    const pattern = compileQuery({ text: 'n.edle', caseSensitive: false, wholeWord: false, regex: true })
    if ('error' in pattern) throw new Error(pattern.error)
    expect(pattern.find('needle')).toEqual([{ column: 1, length: 6 }])

    const many = compileQuery({ text: 'aa', caseSensitive: false, wholeWord: false, regex: false })
    if ('error' in many) throw new Error(many.error)
    expect(many.find('aa aa')).toEqual([{ column: 1, length: 2 }, { column: 4, length: 2 }])

    const broken = compileQuery({ text: '(', caseSensitive: false, wholeWord: false, regex: true })
    expect(broken).toEqual({ error: expect.any(String) })
  })

  it('does not hang on a zero-length regular expression', () => {
    const compiled = compileQuery({ text: 'a*', caseSensitive: false, wholeWord: false, regex: true })
    if ('error' in compiled) throw new Error(compiled.error)
    expect(compiled.find('bbb')).toEqual([])
    expect(compiled.find('ba')).toEqual([{ column: 2, length: 1 }])
  })

  it('keeps CRLF lines and clips a long line without moving the column', async () => {
    const report = await scanFiles({
      files: [{ path: 'a.js', text: 'one needle\r\ntwo needle\r\n' }],
      query,
      signal: new AbortController().signal,
    })
    expect(report.hits.map((hit) => [hit.line, hit.column])).toEqual([[1, 5], [2, 5]])
    const long = `${'x'.repeat(300)}needle${'y'.repeat(300)}`
    const clipped = clipLine(long, 301, 6)
    expect(clipped.lineText).toContain('needle')
    expect(clipped.textOffset).toBeGreaterThan(0)
    expect(previewParts({ ...clipped, column: 301, length: 6 }).mark).toBe('needle')
  })
})

describe('find in files over the workspace', () => {
  it('uses the unsaved buffer instead of the copy on disk and does not write it back', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'disk needle\n', 'b.js': 'clean\n' })
    const before = workspace.snapshot()
    const signal = new AbortController().signal
    const missed = await searchProject(workspace, {
      'a.js': { content: 'unsaved other\n', saved: 'disk needle\n' },
    }, query, signal)
    expect(missed.hits).toEqual([])
    expect(workspace.snapshot()).toEqual(before)

    const found = await searchProject(workspace, {
      'a.js': { content: 'unsaved needle\n', saved: 'disk needle\n' },
      'b.js': { content: 'clean\n', saved: 'clean\n' },
    }, query, signal)
    expect(found.hits).toHaveLength(1)
    expect(found.hits[0]).toMatchObject({ path: 'a.js', line: 1, column: 9, lineText: 'unsaved needle' })
    expect(workspace.snapshot()).toEqual(before)
  })

  it('finds a dirty buffer that is not on disk, including one inside an ignored folder', async () => {
    const workspace = new MemoryWorkspace({ 'node_modules/pkg/a.js': 'disk needle\n', 'src/a.js': 'nope\n' })
    const found = await searchProject(workspace, {
      'new.js': { content: 'fresh needle\n', saved: '' },
      'node_modules/pkg/a.js': { content: 'dirty needle\n', saved: 'disk needle\n' },
    }, query, new AbortController().signal)
    expect(found.hits.map((hit) => [hit.path, hit.lineText])).toEqual([
      ['new.js', 'fresh needle'],
      ['node_modules/pkg/a.js', 'dirty needle'],
    ])
    expect(workspace.snapshot()['node_modules/pkg/a.js']).toBe('disk needle\n')
  })

  it('skips heavy directories on disk', async () => {
    const workspace = new MemoryWorkspace({
      'src/a.js': 'needle\n',
      'src/node_modules_ok.js': 'needle\n',
      'node_modules/pkg/a.js': 'needle\n',
      '.git/config': 'needle\n',
      'dist/app.js': 'needle\n',
      'build/out.js': 'needle\n',
    })
    const report = await searchProject(workspace, {}, query, new AbortController().signal)
    expect(report.hits.map((hit) => hit.path)).toEqual(['src/a.js', 'src/node_modules_ok.js'])
    const listed = await workspace.listFiles()
    expect(listed.files.map((file) => file.path)).toEqual(['src/a.js', 'src/node_modules_ok.js'])
    expect(searchStatus(report, 'done')).toContain('已跳过 node_modules、.git、dist、build')
  })

  it('tells the disk search to leave dirty paths out', async () => {
    let exclude: string[] = []
    const workspace = {
      async searchContent(input: ContentQuery) {
        exclude = input.exclude
        return emptyReport()
      },
    }
    await searchProject(workspace, {
      'a.js': { content: 'dirty', saved: 'old' },
      'b.js': { content: 'same', saved: 'same' },
    }, query, new AbortController().signal)
    expect(exclude).toEqual(['a.js'])
  })
})

describe('find in files limits', () => {
  it('stops when the signal aborts and does not report the unread files as matches', async () => {
    const files = Array.from({ length: 10 }, (_, index) => ({ path: `f${index}.js`, text: 'needle' }))
    const controller = new AbortController()
    let sleeps = 0
    const report = await scanFiles({
      files,
      query,
      signal: controller.signal,
      limits: { yieldEvery: 1, maxMatches: 100, maxFiles: 100, maxMillis: 100_000 },
      sleep: async () => {
        sleeps += 1
        if (sleeps === 2) controller.abort()
      },
    })
    expect(report.cancelled).toBe(true)
    expect(report.scanned).toBeGreaterThan(0)
    expect(report.scanned).toBeLessThan(10)
    expect(searchStatus(report, 'done')).toContain('已取消')
  })

  it('says when matches or the file list are truncated', async () => {
    const files = Array.from({ length: 6 }, (_, index) => ({ path: `f${index}.js`, text: 'needle needle' }))
    const matches = await scanFiles({
      files,
      query,
      signal: new AbortController().signal,
      limits: { maxMatches: 3, maxFiles: 100, maxMillis: 100_000 },
    })
    expect(matches.hits).toHaveLength(3)
    expect(matches.truncatedMatches).toBe(true)
    expect(searchStatus(matches, 'done')).toContain('结果已截断')

    const tree = await scanFiles({
      files,
      query,
      signal: new AbortController().signal,
      limits: { maxMatches: 100, maxFiles: 4, maxMillis: 100_000 },
    })
    expect(tree.scanned).toBe(4)
    expect(tree.truncatedFiles).toBe(true)
    expect(searchStatus(tree, 'done')).toContain('文件超过 4 个')
  })

  it('says when the search runs out of time or skips a large or binary file', async () => {
    let now = 0
    const timed = await scanFiles({
      files: [{ path: 'a.js', text: 'needle' }, { path: 'b.js', text: 'needle' }],
      query,
      signal: new AbortController().signal,
      now: () => now,
      sleep: async () => { now = 5_000 },
      limits: { maxMillis: 1_000, yieldEvery: 1, maxMatches: 10, maxFiles: 10 },
    })
    expect(timed.timedOut).toBe(true)
    expect(timed.scanned).toBe(1)
    expect(searchStatus(timed, 'done')).toContain('搜索超时')

    const skipped = await scanFiles({
      files: [
        { path: 'big.js', text: 'needle', bytes: 50 },
        { path: 'bin.js', text: 'needle\0hidden' },
        { path: 'ok.js', text: 'needle' },
      ],
      query,
      signal: new AbortController().signal,
      limits: { maxFileBytes: 10 },
    })
    expect(skipped.hits.map((hit) => hit.path)).toEqual(['ok.js'])
    expect(skipped.skippedLarge).toBe(1)
    expect(skipped.skippedBinary).toBe(1)
    expect(searchStatus(skipped, 'done')).toContain('跳过 1 个过大的文件')
    expect(searchStatus(skipped, 'done')).toContain('跳过 1 个二进制文件')
  })

  it('reports an invalid regular expression instead of an empty success', async () => {
    const report = await searchProject(
      new MemoryWorkspace({ 'a.js': 'needle\n' }),
      {},
      { text: '(', caseSensitive: false, wholeWord: false, regex: true },
      new AbortController().signal,
    )
    expect(report.badRegex).toBe(true)
    expect(report.hits).toEqual([])
    expect(searchStatus(report, 'done')).toBe('正则表达式无效')
  })

  it('a newer search or a closed panel makes the previous result stale', async () => {
    const session = createSearchSession()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const first = session.start(async (signal) => {
      await gate
      return { ...emptyReport(), cancelled: signal.aborted }
    })
    const second = session.start(async () => ({ ...emptyReport(), cancelled: false }))
    release()
    const [older, newer] = await Promise.all([first, second])
    expect(older.stale).toBe(true)
    expect(older.cancelled).toBe(true)
    expect(newer.stale).toBe(false)

    const closing = createSearchSession()
    let open: () => void = () => undefined
    const wait = new Promise<void>((resolve) => { open = resolve })
    const pending = closing.start(async (signal) => {
      await wait
      return { ...emptyReport(), cancelled: signal.aborted }
    })
    closing.cancel()
    open()
    const closed = await pending
    expect(closed.stale).toBe(true)
    expect(closed.cancelled).toBe(true)
  })
})

describe('file name search on a large tree', () => {
  it('says the index was cut off instead of dropping the tail quietly', async () => {
    const files: Record<string, string> = { 'src/keep.js': 'x' }
    for (let index = 0; index < FILE_INDEX_LIMIT; index += 1) files[`f${String(index).padStart(5, '0')}.txt`] = 'x'
    const listed = await new MemoryWorkspace(files).listFiles()
    expect(listed.truncated).toBe(true)
    expect(listed.files).toHaveLength(FILE_INDEX_LIMIT)
    expect(listed.limit).toBe(FILE_INDEX_LIMIT)
    expect(listed.files.some((file) => file.path === 'src/keep.js')).toBe(false)
    const empty = fileListNote({ phase: 'ready', truncated: true, limit: listed.limit, unreadable: 0, matchCount: 0, query: 'keep.js' })
    expect(empty).toContain('没有匹配')
    expect(empty).toContain(String(FILE_INDEX_LIMIT))
    const some = fileListNote({ phase: 'ready', truncated: true, limit: listed.limit, unreadable: 0, matchCount: 3, query: 'f' })
    expect(some?.startsWith('没有匹配')).toBe(false)
    expect(fileListNote({ phase: 'error', truncated: false, limit: 0, unreadable: 0, matchCount: 0, query: '' })).toBe('文件列表没有读完')
    expect(fileListNote({ phase: 'loading', truncated: false, limit: 0, unreadable: 0, matchCount: 0, query: '' })).toContain('正在读取')
    expect(fileListNote({ phase: 'ready', truncated: false, limit: SEARCH_LIMITS.maxFiles, unreadable: 2, matchCount: 1, query: '' })).toContain('2 个目录没能读取')
    expect(fileListNote({ phase: 'ready', truncated: false, limit: SEARCH_LIMITS.maxFiles, unreadable: 0, matchCount: 0, query: 'zzz' })).toBeNull()
  })
})

describe('opening a match', () => {
  it('clamps the selection into the open buffer', () => {
    expect(selectionForMatch({ line: 2, column: 3, length: 4 }, 10, () => 20)).toEqual({
      startLine: 2, startColumn: 3, endLine: 2, endColumn: 7,
    })
    expect(selectionForMatch({ line: 99, column: 50, length: 10 }, 3, () => 5)).toEqual({
      startLine: 3, startColumn: 5, endLine: 3, endColumn: 5,
    })
  })
})
