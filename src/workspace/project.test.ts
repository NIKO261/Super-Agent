import { describe, expect, it } from 'vitest'
import { dirtyPaths, dirtyUnder, freshEditorState, pickedFolder, planCreate, projectNameError, switchGate, workspaceTitle } from './project'

describe('project names', () => {
  it('accepts a normal folder name', () => {
    expect(projectNameError('notes')).toBeNull()
    expect(projectNameError('  my project  ')).toBeNull()
    expect(planCreate('notes', 'missing')).toEqual({ ok: true, name: 'notes', scaffold: false })
  })

  it('rejects empty, reserved, and path-like names', () => {
    expect(projectNameError('   ')).toBe('empty')
    expect(projectNameError('..')).toBe('invalid')
    expect(projectNameError('a/b')).toBe('invalid')
    expect(projectNameError('a\\b')).toBe('invalid')
    expect(projectNameError('con')).toBe('invalid')
    expect(projectNameError('aux.txt')).toBe('invalid')
    expect(projectNameError('name.')).toBe('invalid')
    expect(projectNameError('has:colon')).toBe('invalid')
  })

  it('does not reuse a folder that already exists', () => {
    expect(planCreate('notes', 'present')).toEqual({ ok: false, reason: 'exists' })
  })
})

describe('leaving a workspace', () => {
  const buffers = {
    'src/a.js': { content: 'dirty', saved: 'clean' },
    'src/b.js': { content: 'same', saved: 'same' },
  }

  it('lists only unsaved files', () => {
    expect(dirtyPaths(buffers)).toEqual(['src/a.js'])
  })

  it('collects dirty buffers for a file or a folder, and not a sibling prefix', () => {
    const tree = {
      ...buffers,
      'src/nested/c.js': { content: 'c1', saved: 'c0' },
      'src2/a.js': { content: 's1', saved: 's0' },
      'other.js': { content: 'o1', saved: 'o0' },
    }
    expect(dirtyUnder(tree, 'src/a.js')).toEqual(['src/a.js'])
    expect(dirtyUnder(tree, 'src')).toEqual(['src/a.js', 'src/nested/c.js'])
    expect(dirtyUnder(tree, 'src2')).toEqual(['src2/a.js'])
    expect(dirtyUnder(tree, 'missing.js')).toEqual([])
  })

  it('asks before discarding edits, and a running agent always stays', () => {
    expect(switchGate({ running: true, dirty: [], choice: null })).toBe('running')
    expect(switchGate({ running: false, dirty: ['src/a.js'], choice: null })).toBe('ask')
    expect(switchGate({ running: false, dirty: ['src/a.js'], choice: 'cancel' })).toBe('cancel')
    expect(switchGate({ running: false, dirty: ['src/a.js'], choice: 'discard' })).toBe('proceed')
    expect(switchGate({ running: false, dirty: ['src/a.js'], choice: 'save', saved: true })).toBe('proceed')
    expect(switchGate({ running: false, dirty: ['src/a.js'], choice: 'save', saved: false })).toBe('cancel')
    expect(switchGate({ running: false, dirty: ['src/a.js'], choice: 'save' })).toBe('cancel')
    expect(switchGate({ running: false, dirty: [], choice: null })).toBe('proceed')
  })

  it('drops editor state on a switch so the next folder cannot undo the previous one', () => {
    const next = freshEditorState()
    expect(next.tabs).toEqual([])
    expect(next.activePath).toBeNull()
    expect(next.undo).toEqual([])
    expect(next.buffers).toEqual({})
  })

  it('treats a dismissed folder dialog as a cancel', () => {
    expect(pickedFolder(null)).toBeNull()
    expect(pickedFolder('')).toBeNull()
    expect(pickedFolder(['C:\\src'])).toBeNull()
    expect(pickedFolder('C:\\src\\notes')).toBe('C:\\src\\notes')
  })
})

describe('workspace title', () => {
  it('prefers the project name, then the folder, then lumen', () => {
    expect(workspaceTitle({ folder: 'C:\\src\\notes', label: 'notes' })).toBe('notes')
    expect(workspaceTitle({ folder: 'C:\\src\\notes', label: '' })).toBe('notes')
    expect(workspaceTitle({ folder: null, label: '' })).toBe('lumen')
  })
})
