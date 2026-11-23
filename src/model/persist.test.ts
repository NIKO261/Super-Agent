import { afterEach, describe, expect, it, vi } from 'vitest'
import { emptyUsage } from '../agent/usage'
import type { EditRecord } from '../ax/run'
import { loadPersisted, prepareUndoForDisk, readPersistedUndo, savePersisted } from './persist'
import type { TurnCheckpoint } from './turn-recovery'
import { defaultSettings, type Persisted } from './types'

const KEY = 'super-agent.v1'

afterEach(() => {
  vi.unstubAllGlobals()
})

function installStorage(setItem?: (key: string, value: string) => void) {
  const jar = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => jar.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (setItem) setItem(key, value)
      jar.set(key, value)
    },
    removeItem: (key: string) => {
      jar.delete(key)
    },
    clear: () => jar.clear(),
  })
  return jar
}

function edit(path: string, before: string, after: string): EditRecord {
  return { path, before, after }
}

function checkpoint(sessionId: string, prompt: string, edits: EditRecord[] = [edit('a.js', 'v0', 'v1')]): TurnCheckpoint {
  return {
    sessionId,
    workspaceEpoch: 4,
    workspaceKey: 'memory',
    messages: [{ id: 'm0', role: 'user', content: 'earlier' }],
    transcript: [{ role: 'user', content: 'earlier' }],
    prompt,
    hadImages: false,
    shell: false,
    edits,
    usage: { ...emptyUsage, promptTokens: 12, completionTokens: 3 },
  }
}

function blob(extra: Partial<Persisted> = {}): Persisted {
  return {
    version: 1,
    settings: { ...defaultSettings, apiKey: 'sk-test-key' },
    sessions: [{ id: 's-active', title: 'keep', messages: [], transcript: [], updatedAt: 1 }],
    activeSessionId: 's-active',
    tabs: ['a.js'],
    activePath: 'a.js',
    files: { 'a.js': 'v1' },
    drafts: { 'a.js': 'typed' },
    expanded: [],
    sidebarWidth: 248,
    agentWidth: 400,
    terminalHeight: 230,
    sidebarOpen: true,
    agentOpen: true,
    terminalOpen: true,
    wrap: false,
    workspaceKey: 'memory',
    ...extra,
  }
}

describe('persisted undo', () => {
  it('round-trips a version-1 undo stack and treats a missing field as none', () => {
    installStorage()
    const undo = [checkpoint('s-active', '改一下')]
    savePersisted(blob({ undo }))
    const loaded = loadPersisted()
    expect(loaded?.version).toBe(1)
    expect(loaded?.workspaceKey).toBe('memory')
    expect(loaded?.drafts).toEqual({ 'a.js': 'typed' })
    expect(readPersistedUndo(loaded)).toEqual(undo)
    expect(JSON.stringify(loaded?.undo)).not.toContain('sk-test-key')
    expect(loaded?.settings.apiKey).toBe('sk-test-key')

    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Persisted
    delete raw.undo
    localStorage.setItem(KEY, JSON.stringify(raw))
    const older = loadPersisted()
    expect(older?.version).toBe(1)
    expect(older?.undo).toBeUndefined()
    expect(readPersistedUndo(older)).toEqual([])
    expect(readPersistedUndo(null)).toEqual([])
  })

  it('rejects another version and skips a checkpoint that is not a turn', () => {
    installStorage()
    localStorage.setItem(KEY, JSON.stringify({ ...blob(), version: 2 }))
    expect(loadPersisted()).toBeNull()
    localStorage.setItem(KEY, '{')
    expect(loadPersisted()).toBeNull()

    const good = checkpoint('s-active', '留下')
    const stack = readPersistedUndo({
      undo: [null, { sessionId: '' }, { ...good, edits: [{ path: 'a.js' }, good.edits[0], 'nope'] }, good],
    })
    expect(stack).toHaveLength(2)
    expect(stack[0]?.edits).toEqual([good.edits[0]])
    expect(stack[1]?.prompt).toBe('留下')
    expect(readPersistedUndo({ undo: [{ ...good, usage: undefined }] })[0]?.usage).toEqual(emptyUsage)
  })

  it('keeps the last 20 checkpoints', () => {
    const undo = Array.from({ length: 25 }, (_, index) => checkpoint('s-active', `p${index}`, []))
    expect(readPersistedUndo({ undo }).map((item) => item.prompt)).toEqual(undo.slice(-20).map((item) => item.prompt))
  })

  it('drops image bytes and tool edit payloads, and keeps the file restore edits', () => {
    const image = 'data:image/png;base64,AAAA'
    const prepared = prepareUndoForDisk([
      {
        ...checkpoint('s-active', '看图', [edit('a.js', 'v0', 'v1')]),
        hadImages: true,
        transcript: [{ role: 'user', content: [{ type: 'text', text: '看' }, { type: 'image_url', image_url: { url: image } }] }],
        messages: [{
          id: 'm1',
          role: 'assistant',
          content: '好',
          tools: [{ id: 't', script: 'write a.js', output: 'ok', status: 'ok', edits: [edit('a.js', 'v0', 'v1')] }],
        }],
      },
    ])
    const saved = JSON.stringify(prepared)
    expect(saved).not.toContain(image)
    expect(saved).not.toContain('base64')
    expect(prepared[0]?.edits).toEqual([edit('a.js', 'v0', 'v1')])
    expect(prepared[0]?.messages[0]?.tools?.[0]?.edits).toBeUndefined()
    expect(prepared[0]?.hadImages).toBe(true)
    expect(prepared).toHaveLength(1)
    const extra = Array.from({ length: 25 }, (_, index) => checkpoint('s-active', `p${index}`, []))
    expect(prepareUndoForDisk(extra)).toHaveLength(20)
  })

  it('keeps the active turn when a newer other-session turn would fit by itself', () => {
    installStorage((_key, value) => {
      const parsed = JSON.parse(value) as { undo?: { prompt: string }[] }
      if ((parsed.undo?.length ?? 0) > 1) throw new Error('quota')
    })
    savePersisted(blob({
      undo: [
        checkpoint('s-active', 'active-turn', []),
        checkpoint('s-other', 'newer-other', []),
      ],
    }))
    expect(readPersistedUndo(loadPersisted()).map((item) => item.prompt)).toEqual(['active-turn'])
  })

  it('keeps the newest active checkpoint when the full stack does not fit', () => {
    const jar = installStorage((_key, value) => {
      if (value.includes('HUGE')) throw new Error('quota')
    })
    const active = checkpoint('s-active', 'keep-me', [edit('a.js', 'v0', 'v1')])
    const older = checkpoint('s-other', 'older', [])
    const huge = checkpoint('s-other', 'HUGE', [edit('big.js', '0', '1')])
    savePersisted(blob({ undo: [older, active, huge] }))
    const loaded = loadPersisted()
    expect(loaded?.sessions[0]?.title).toBe('keep')
    expect(loaded?.drafts).toEqual({ 'a.js': 'typed' })
    expect(readPersistedUndo(loaded).map((item) => item.prompt)).toEqual(['keep-me'])
    expect(jar.get(KEY)).toContain('keep-me')
    expect(jar.get(KEY)).not.toContain('HUGE')
  })

  it('does not throw when nothing can be stored', () => {
    installStorage(() => {
      throw new Error('quota')
    })
    expect(() => savePersisted(blob({ undo: [checkpoint('s-active', '改一下')] }))).not.toThrow()
    expect(localStorage.getItem(KEY)).toBeNull()
  })
})
