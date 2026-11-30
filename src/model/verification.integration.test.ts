import { afterEach, describe, expect, it, vi } from 'vitest'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { flushPersistedState, resetDiskSyncForTests, syncWorkspaceFromDisk, useIde, workspaceIo } from './store'
import type { BufferState } from './types'
import { emptyVerification, formatVerificationLabel, formatVerificationTitle } from './verification'

function arm(workspace: MemoryWorkspace, buffers: Record<string, BufferState>, tabs = Object.keys(buffers)) {
  setWorkspace(workspace)
  useIde.setState({
    ready: true,
    entries: {},
    expanded: { '': true },
    tabs,
    activePath: tabs[0] ?? null,
    buffers,
    externalToken: 1,
    leavePrompt: null,
    projectPrompt: null,
    diskPrompt: null,
    review: null,
    pendingPs: null,
    status: '',
    running: false,
    settings: { ...useIde.getState().settings, confirmTerminal: false },
    verification: emptyVerification(),
  })
  return workspace
}

function signal() {
  return new AbortController().signal
}

afterEach(() => {
  if (useIde.getState().leavePrompt) useIde.getState().answerLeave('cancel')
  if (useIde.getState().projectPrompt) useIde.getState().cancelProjectName()
  if (useIde.getState().diskPrompt) useIde.getState().answerDisk('stay')
  if (useIde.getState().pendingPs) useIde.getState().pendingPs?.resolve(false)
  resetDiskSyncForTests()
  flushPersistedState()
  vi.unstubAllGlobals()
  replaceWithSample()
  useIde.setState({
    ready: false,
    entries: {},
    expanded: { '': true },
    tabs: [],
    activePath: null,
    buffers: {},
    externalToken: 0,
    status: '',
    running: false,
    leavePrompt: null,
    projectPrompt: null,
    diskPrompt: null,
    review: null,
    pendingPs: null,
    verification: emptyVerification(),
    settings: { ...useIde.getState().settings, confirmTerminal: false },
  })
})

describe('command evidence through the workspace hook', () => {
  it('records a real test exit code and ignores the word passed in other output', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 0, output: 'ok' })
    const passed = await workspaceIo(signal()).exec('npm test', signal())
    expect(passed).toEqual({ code: 0, output: 'ok' })
    expect(useIde.getState().verification.lastTest).toMatchObject({ command: 'npm test', code: 0, fresh: true, disposition: 'ran' })
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')

    workspace.exec = async () => ({ code: 0, output: '12 passed' })
    await workspaceIo(signal()).exec('echo 12 passed', signal())
    expect(useIde.getState().verification.lastTest?.command).toBe('npm test')
    expect(useIde.getState().verification.lastCommand).toMatchObject({ command: 'echo 12 passed', code: 0 })
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')

    workspace.exec = async () => ({ code: 1, output: 'Tests: 12 passed, 1 failed' })
    await workspaceIo(signal()).exec('npm test', signal())
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试失败 · exit 1')
  })

  it('does not parse rejected or aborted text from a process that actually ran', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 1, output: 'rejected' })
    await workspaceIo(signal()).exec('npm test', signal())
    expect(useIde.getState().verification.lastTest).toMatchObject({ disposition: 'ran', code: 1, fresh: true })
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试失败 · exit 1')

    workspace.exec = async () => ({ code: 1, output: 'aborted' })
    await workspaceIo(signal()).exec('npx vitest run', signal())
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试失败 · exit 1')
  })

  it('asks before running, and a rejection neither runs nor claims a test', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'a1')
    let called = false
    workspace.exec = async () => {
      called = true
      return { code: 0, output: 'ok' }
    }
    useIde.setState({ settings: { ...useIde.getState().settings, confirmTerminal: true } })
    const pending = workspaceIo(signal()).exec('npm test', signal())
    await vi.waitFor(() => expect(useIde.getState().pendingPs?.command).toBe('npm test'))
    expect(called).toBe(false)
    useIde.getState().pendingPs?.resolve(false)
    expect(await pending).toEqual({ code: 1, output: 'rejected' })
    expect(called).toBe(false)
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a0', saved: 'a0' })
    expect(useIde.getState().verification.lastTest).toBeNull()
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('未执行 · 已拒绝')
  })

  it('keeps an earlier real pass when a later test command is rejected', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 0, output: 'ok' })
    await workspaceIo(signal()).exec('npm test', signal())
    useIde.setState({ settings: { ...useIde.getState().settings, confirmTerminal: true } })
    const pending = workspaceIo(signal()).exec('npm test', signal())
    await vi.waitFor(() => expect(useIde.getState().pendingPs).not.toBeNull())
    useIde.getState().pendingPs?.resolve(false)
    await pending
    expect(useIde.getState().verification.lastTest).toMatchObject({ code: 0, fresh: true, disposition: 'ran' })
    expect(useIde.getState().verification.lastCommand?.disposition).toBe('rejected')
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')
  })

  it('runs after approval', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    let called = false
    workspace.exec = async () => {
      called = true
      return { code: 0, output: 'ok' }
    }
    useIde.setState({ settings: { ...useIde.getState().settings, confirmTerminal: true } })
    const pending = workspaceIo(signal()).exec('npm.cmd test', signal())
    await vi.waitFor(() => expect(useIde.getState().pendingPs).not.toBeNull())
    useIde.getState().pendingPs?.resolve(true)
    expect(await pending).toEqual({ code: 0, output: 'ok' })
    expect(called).toBe(true)
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')
  })

  it('does not claim a test for a command aborted before it starts, and does not sync', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'a1')
    const controller = new AbortController()
    controller.abort()
    let called = false
    workspace.exec = async () => {
      called = true
      return { code: 0, output: 'ok' }
    }
    const result = await workspaceIo(controller.signal).exec('npm test', controller.signal)
    expect(result).toEqual({ code: 1, output: 'aborted' })
    expect(called).toBe(false)
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a0', saved: 'a0' })
    expect(useIde.getState().verification.lastTest).toBeNull()
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('未执行 · 已中止')
  })

  it('treats an abort during the process as not a test run, and still syncs files it wrote', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 0, output: 'ok' })
    await workspaceIo(signal()).exec('npm test', signal())
    const controller = new AbortController()
    workspace.exec = async () => {
      await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'a1')
      controller.abort()
      return { code: 0, output: '12 passed' }
    }
    const result = await workspaceIo(controller.signal).exec('npm test', controller.signal)
    expect(result).toEqual({ code: 1, output: 'aborted' })
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(useIde.getState().verification.lastTest).toMatchObject({ code: 0, fresh: false, stalePaths: ['a.js'] })
    expect(useIde.getState().verification.lastCommand).toMatchObject({ disposition: 'aborted', code: 1 })
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试已过期 · 此前 exit 0')
  })

  it('does not let a passing disk test cover an unsaved buffer', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0', 'b.js': 'b0' }), {
      'a.js': { content: 'a0', saved: 'a0' },
      'b.js': { content: 'dirty', saved: 'b0' },
    })
    workspace.exec = async () => {
      await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'a1')
      return { code: 0, output: 'ok' }
    }
    await workspaceIo(signal()).exec('npm test', signal())
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'dirty', saved: 'b0' })
    expect(await workspace.read('b.js')).toBe('b0')
    expect(useIde.getState().verification.lastTest?.fresh).toBe(false)
    expect(useIde.getState().verification.lastTest?.stalePaths).toEqual([])
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试已过期 · 此前 exit 0')
  })

  it('keeps a test fresh when the only disk change is a file the test command wrote', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => {
      await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'a1')
      return { code: 0, output: 'ok' }
    }
    await workspaceIo(signal()).exec('npm test', signal())
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(useIde.getState().verification.lastTest).toMatchObject({ fresh: true, code: 0, stalePaths: [] })
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')
  })

  it('still attributes command writes when a disk sync was already in flight', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    let releaseList: (() => void) | undefined
    workspace.list = async (dir) => {
      if (!releaseList && dir === '') await new Promise<void>((resolve) => { releaseList = resolve })
      return MemoryWorkspace.prototype.list.call(workspace, dir)
    }
    const syncing = syncWorkspaceFromDisk()
    await vi.waitFor(() => expect(releaseList).toBeTypeOf('function'))
    let wrote = false
    workspace.exec = async () => {
      await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'a1')
      wrote = true
      return { code: 0, output: 'ok' }
    }
    const done = workspaceIo(signal()).exec('npm test', signal())
    await vi.waitFor(() => expect(wrote).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    releaseList?.()
    await done
    await syncing
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(useIde.getState().verification.lastTest?.fresh).toBe(true)
  })

  it('stales a run when the editor changes while the command is in flight', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => {
      useIde.getState().onUserEdit('a.js', 'typed')
      return { code: 0, output: 'ok' }
    }
    await workspaceIo(signal()).exec('npm test', signal())
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'typed', saved: 'a0' })
    expect(await workspace.read('a.js')).toBe('a0')
    expect(useIde.getState().verification.lastTest?.fresh).toBe(false)
    expect(useIde.getState().verification.lastTest?.stalePaths).toEqual([])
  })

  it('stales a fresh run on a later edit, but not on mkdir', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 0, output: 'ok' })
    const io = workspaceIo(signal())
    await io.exec('npm test', signal())
    await io.mkdir('notes')
    expect(useIde.getState().verification.lastTest?.fresh).toBe(true)
    expect(useIde.getState().verification.lastTest?.stalePaths).toEqual([])
    await io.write('a.js', 'next')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'next', saved: 'next' })
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试已过期 · 此前 exit 0')
    expect(useIde.getState().verification.lastTest?.stalePaths).toEqual(['a.js'])
  })

  it('syncs a thrown command and replaces a passing test', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 0, output: 'ok' })
    await workspaceIo(signal()).exec('npm test', signal())
    workspace.exec = async () => {
      await MemoryWorkspace.prototype.write.call(workspace, 'a.js', 'x')
      throw new Error('boom')
    }
    await expect(workspaceIo(signal()).exec('npm test', signal())).rejects.toThrow('boom')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'x', saved: 'x' })
    expect(useIde.getState().verification.lastTest).toMatchObject({
      command: 'npm test',
      disposition: 'incomplete',
      fresh: true,
      stalePaths: [],
    })
    expect(useIde.getState().verification.lastTest?.outputExcerpt).toContain('boom')
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('未完成 · 未返回')
    expect(formatVerificationLabel(useIde.getState().verification)).not.toContain('测试通过')
    expect(formatVerificationTitle(useIde.getState().verification)).not.toContain('exit')
  })

  it('replaces a passing test when the safety cap times out', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 0, output: 'ok' })
    await workspaceIo(signal()).exec('npm test', signal())
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')
    const output = 'Error: boom\napi_key=supersecretvalue'
    workspace.exec = async () => {
      throw `timeout\n${output}`
    }
    await expect(workspaceIo(signal()).exec('npm test', signal())).rejects.toBe(`timeout\n${output}`)
    const evidence = useIde.getState().verification
    expect(evidence.lastTest).toMatchObject({ command: 'npm test', disposition: 'timedOut', fresh: true })
    expect(evidence.lastCommand).toMatchObject({ command: 'npm test', disposition: 'timedOut' })
    expect(evidence.lastTest?.outputExcerpt).toContain('Error: boom')
    expect(evidence.lastTest?.outputExcerpt).toContain('api_key=supersecretvalue')
    expect(formatVerificationLabel(evidence)).toBe('未完成 · 已超时')
    expect(formatVerificationLabel(evidence)).not.toContain('测试通过')
    expect(formatVerificationLabel(evidence)).not.toContain('测试失败')
    const title = formatVerificationTitle(evidence) ?? ''
    expect(title).toContain('命令已超时，没有完成，不能说明测试通过')
    expect(title).toContain('Error: boom')
    expect(title).toContain('[secret]')
    expect(title).not.toContain('supersecretvalue')
    expect(title).not.toContain('exit')
    expect(title).not.toContain('中止')
  })

  it('records a timed-out non-test without treating it as test evidence', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 0, output: 'ok' })
    await workspaceIo(signal()).exec('npm test', signal())
    workspace.exec = async () => {
      throw new Error('timeout')
    }
    await expect(workspaceIo(signal()).exec('cargo build', signal())).rejects.toThrow('timeout')
    expect(useIde.getState().verification.lastTest).toMatchObject({ command: 'npm test', code: 0, disposition: 'ran', fresh: true })
    expect(useIde.getState().verification.lastCommand).toMatchObject({ command: 'cargo build', disposition: 'timedOut' })
    expect(useIde.getState().verification.lastCommand?.outputExcerpt).toBe('')
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')
  })

  it('does not treat an error that merely starts with timeout as the safety cap', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 0, output: 'ok' })
    await workspaceIo(signal()).exec('npm test', signal())
    workspace.exec = async () => {
      throw new Error('timeout waiting for lock')
    }
    await expect(workspaceIo(signal()).exec('npm test', signal())).rejects.toThrow('timeout waiting for lock')
    expect(useIde.getState().verification.lastTest).toMatchObject({ command: 'npm test', disposition: 'incomplete' })
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('未完成 · 未返回')
    expect(formatVerificationTitle(useIde.getState().verification)).toContain('timeout waiting for lock')
    expect(formatVerificationTitle(useIde.getState().verification)).not.toContain('已超时')
  })

  it('still records a finished exit, a rejection, and an abort', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 0, output: 'ok' })
    expect(await workspaceIo(signal()).exec('npm test', signal())).toEqual({ code: 0, output: 'ok' })
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')
    workspace.exec = async () => ({ code: 2, output: 'nope' })
    expect(await workspaceIo(signal()).exec('npm test', signal())).toEqual({ code: 2, output: 'nope' })
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试失败 · exit 2')
    useIde.setState({ settings: { ...useIde.getState().settings, confirmTerminal: true } })
    const pending = workspaceIo(signal()).exec('npm test', signal())
    await vi.waitFor(() => expect(useIde.getState().pendingPs?.command).toBe('npm test'))
    useIde.getState().pendingPs?.resolve(false)
    expect(await pending).toEqual({ code: 1, output: 'rejected' })
    expect(useIde.getState().verification.lastTest).toMatchObject({ code: 2, disposition: 'ran', fresh: true })
    expect(useIde.getState().verification.lastCommand?.disposition).toBe('rejected')
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试失败 · exit 2')
    const controller = new AbortController()
    controller.abort()
    expect(await workspaceIo(controller.signal).exec('echo hi', controller.signal)).toEqual({ code: 1, output: 'aborted' })
    expect(useIde.getState().verification.lastCommand).toMatchObject({ command: 'echo hi', disposition: 'aborted' })
    expect(useIde.getState().verification.lastTest).toMatchObject({ code: 2, disposition: 'ran' })
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试失败 · exit 2')
  })

  it('drops evidence when the workspace switches while a command is still running', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started!: () => void
    const startedGate = new Promise<void>((resolve) => { started = resolve })
    workspace.exec = async () => {
      started()
      await gate
      return { code: 0, output: 'ok' }
    }
    const running = workspaceIo(signal()).exec('npm test', signal())
    await startedGate
    const switching = useIde.getState().newProject()
    await vi.waitFor(() => expect(useIde.getState().projectPrompt).not.toBeNull())
    useIde.getState().setProjectName('other')
    useIde.getState().submitProjectName()
    await switching
    release()
    expect(await running).toEqual({ code: 0, output: 'ok' })
    expect(useIde.getState().settings.label).toBe('other')
    expect(useIde.getState().verification).toEqual(emptyVerification())
  })

  it('does not record a rejected command onto the workspace that replaced it', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    let called = false
    workspace.exec = async () => {
      called = true
      return { code: 0, output: 'ok' }
    }
    useIde.setState({ settings: { ...useIde.getState().settings, confirmTerminal: true } })
    const pending = workspaceIo(signal()).exec('npm test', signal())
    await vi.waitFor(() => expect(useIde.getState().pendingPs?.command).toBe('npm test'))
    const switching = useIde.getState().newProject()
    await vi.waitFor(() => expect(useIde.getState().projectPrompt).not.toBeNull())
    useIde.getState().setProjectName('other')
    useIde.getState().submitProjectName()
    await switching
    expect(await pending).toEqual({ code: 1, output: 'rejected' })
    expect(called).toBe(false)
    expect(useIde.getState().settings.label).toBe('other')
    expect(useIde.getState().verification).toEqual(emptyVerification())
  })

  it('does not record a pytest loop configured outside the command text', async () => {
    const previous = process.env.PYTEST_ADDOPTS
    delete process.env.PYTEST_ADDOPTS
    try {
      const files = {
        'pytest.ini': '[pytest]\naddopts = --looponfail\n',
        'test_app.py': 'def test_ok():\n    assert True\n',
        'pom.xml': '<project/>',
      }
      const workspace = arm(new MemoryWorkspace(files), {
        'test_app.py': { content: files['test_app.py'], saved: files['test_app.py'] },
      })
      workspace.exec = async () => ({ code: 0, output: 'looping' })
      await workspaceIo(signal()).exec('pytest', signal())
      expect(useIde.getState().verification.lastTest).toBeNull()
      expect(formatVerificationLabel(useIde.getState().verification)).toBe('命令成功 · exit 0')
      expect(useIde.getState().verification.lastCommand?.pytestSources).toEqual({ configAddopts: '--looponfail' })

      await workspaceIo(signal()).exec('pytest -o addopts=-q', signal())
      expect(useIde.getState().verification.lastTest).toMatchObject({ command: 'pytest -o addopts=-q', code: 0, fresh: true })
      expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')

      await workspaceIo(signal()).exec('python -m unittest -f', signal())
      expect(useIde.getState().verification.lastTest).toMatchObject({ command: 'python -m unittest -f', code: 0 })

      await workspaceIo(signal()).exec('mvn -f pom.xml test', signal())
      expect(useIde.getState().verification.lastTest).toMatchObject({ command: 'mvn -f pom.xml test', code: 0 })

      process.env.PYTEST_ADDOPTS = '--looponfail'
      await workspaceIo(signal()).exec('pytest -q', signal())
      expect(useIde.getState().verification.lastTest?.command).toBe('mvn -f pom.xml test')
      expect(useIde.getState().verification.lastCommand).toMatchObject({
        command: 'pytest -q',
        pytestSources: { envAddopts: '--looponfail', configAddopts: '--looponfail' },
      })
      expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')
    } finally {
      if (previous === undefined) delete process.env.PYTEST_ADDOPTS
      else process.env.PYTEST_ADDOPTS = previous
    }
  })

  it('does not record a stopped loop when config discovery follows pytest itself', async () => {
    const previous = process.env.PYTEST_ADDOPTS
    delete process.env.PYTEST_ADDOPTS
    try {
      const rootLoop = {
        'pytest.ini': '[pytest]\naddopts = --looponfail\n',
        'tests/pytest.ini': '[pytest]\naddopts = -q\n',
        'tests/test_foo.py': 'def test_foo():\n    assert True\n',
      }
      const workspace = arm(new MemoryWorkspace(rootLoop), {
        'tests/test_foo.py': { content: rootLoop['tests/test_foo.py'], saved: rootLoop['tests/test_foo.py'] },
      })
      workspace.exec = async () => ({ code: 0, output: '3 passed' })
      await workspaceIo(signal()).exec('pytest --rootdir tests', signal())
      expect(useIde.getState().verification.lastTest).toBeNull()
      expect(formatVerificationLabel(useIde.getState().verification)).toBe('命令成功 · exit 0')

      await workspaceIo(signal()).exec('pytest tests/test_foo.py', signal())
      expect(useIde.getState().verification.lastTest).toMatchObject({ command: 'pytest tests/test_foo.py', code: 0 })
      expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')

      const appLoop = {
        'pytest.ini': '[pytest]\naddopts = -q\n',
        'app/pytest.ini': '[pytest]\naddopts = --looponfail\n',
        'app/test_app.py': 'def test_ok():\n    assert True\n',
      }
      const nested = arm(new MemoryWorkspace(appLoop), {
        'app/test_app.py': { content: appLoop['app/test_app.py'], saved: appLoop['app/test_app.py'] },
      })
      nested.exec = async () => ({ code: 0, output: '3 passed' })
      await workspaceIo(signal()).exec('uv run --directory app pytest', signal())
      expect(useIde.getState().verification.lastTest).toBeNull()
      expect(formatVerificationLabel(useIde.getState().verification)).toBe('命令成功 · exit 0')

      const appQuiet = {
        'pytest.ini': '[pytest]\naddopts = --looponfail\n',
        'app/pytest.ini': '[pytest]\naddopts = -q\n',
        'app/test_app.py': 'def test_ok():\n    assert True\n',
      }
      const quiet = arm(new MemoryWorkspace(appQuiet), {
        'app/test_app.py': { content: appQuiet['app/test_app.py'], saved: appQuiet['app/test_app.py'] },
      })
      quiet.exec = async () => ({ code: 0, output: '3 passed' })
      await workspaceIo(signal()).exec('uv run --directory app pytest', signal())
      expect(useIde.getState().verification.lastTest).toMatchObject({ command: 'uv run --directory app pytest', code: 0 })
      expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试通过 · exit 0')
    } finally {
      if (previous === undefined) delete process.env.PYTEST_ADDOPTS
      else process.env.PYTEST_ADDOPTS = previous
    }
  })

  it('clears evidence when the sample project is reset', async () => {
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 0, output: 'ok' })
    await workspaceIo(signal()).exec('npm test', signal())
    expect(useIde.getState().verification.lastTest).not.toBeNull()
    await useIde.getState().resetSample()
    expect(useIde.getState().verification).toEqual(emptyVerification())
  })

  it('does not persist evidence, and a later keystroke still stales it', async () => {
    const jar = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => jar.get(key) ?? null,
      setItem: (key: string, value: string) => { jar.set(key, value) },
      removeItem: (key: string) => { jar.delete(key) },
      clear: () => jar.clear(),
    })
    vi.stubGlobal('window', {
      setTimeout: (handler: () => void, timeout?: number) => setTimeout(handler, timeout),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })
    const workspace = arm(new MemoryWorkspace({ 'a.js': 'a0' }), { 'a.js': { content: 'a0', saved: 'a0' } })
    workspace.exec = async () => ({ code: 0, output: 'ok' })
    await workspaceIo(signal()).exec('npm test', signal())
    useIde.getState().onUserEdit('a.js', 'typed')
    flushPersistedState()
    const saved = jar.get('super-agent.v1') ?? ''
    expect(saved).not.toContain('lastTest')
    expect(saved).not.toContain('verification')
    expect(saved).not.toContain('stalePaths')
    expect(useIde.getState().verification.lastTest?.stalePaths).toEqual(['a.js'])
    expect(saved).toContain('typed')
    expect(formatVerificationLabel(useIde.getState().verification)).toBe('测试已过期 · 此前 exit 0')
  })
})
