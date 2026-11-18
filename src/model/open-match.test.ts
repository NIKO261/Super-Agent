import { afterEach, describe, expect, it } from 'vitest'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { useIde } from './store'

afterEach(() => {
  replaceWithSample()
  useIde.setState({
    ready: false,
    tabs: [],
    activePath: null,
    buffers: {},
    palette: null,
    reveal: null,
    status: '',
  })
})

describe('opening a find result', () => {
  it('jumps inside the existing dirty tab and does not replace the unsaved text', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'disk needle\n', 'b.js': 'one\ntwo needle\n' })
    setWorkspace(workspace)
    useIde.setState({
      ready: true,
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'unsaved needle\n', saved: 'disk needle\n' } },
      palette: 'find',
      reveal: null,
      status: '',
    })

    await useIde.getState().openPath('a.js', { keepPalette: true, reveal: { line: 1, column: 9, length: 6 } })
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'unsaved needle\n', saved: 'disk needle\n' })
    expect(workspace.snapshot()['a.js']).toBe('disk needle\n')
    expect(useIde.getState().palette).toBe('find')
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().tabs).toEqual(['a.js'])
    expect(useIde.getState().reveal).toMatchObject({ path: 'a.js', line: 1, column: 9, length: 6 })

    await useIde.getState().openPath('b.js', { keepPalette: true, reveal: { line: 2, column: 5, length: 6 } })
    expect(useIde.getState().tabs).toEqual(['a.js', 'b.js'])
    expect(useIde.getState().activePath).toBe('b.js')
    expect(useIde.getState().buffers['a.js']?.content).toBe('unsaved needle\n')
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'one\ntwo needle\n', saved: 'one\ntwo needle\n' })
    expect(useIde.getState().reveal).toMatchObject({ path: 'b.js', line: 2, column: 5, length: 6 })
    expect(useIde.getState().palette).toBe('find')
  })

  it('leaves the dirty tab in place when the result path cannot be opened', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'disk\n' })
    setWorkspace(workspace)
    useIde.setState({
      ready: true,
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'dirty\n', saved: 'disk\n' } },
      palette: 'find',
      reveal: null,
      status: '',
    })
    await useIde.getState().openPath('missing.js', { keepPalette: true, reveal: { line: 1, column: 1, length: 4 } })
    expect(useIde.getState().status).toContain('打不开')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'dirty\n', saved: 'disk\n' })
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().reveal).toBeNull()
    expect(workspace.snapshot()).toEqual({ 'a.js': 'disk\n' })
  })
})
