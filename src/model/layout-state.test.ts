import { describe, expect, it } from 'vitest'
import { replaceWithSample, setWorkspace } from '../workspace/active'
import { MemoryWorkspace } from '../workspace/memory'
import { useIde } from './store'

describe('layout and the open file', () => {
  it('keeps the file and the saved pane sizes across repeated toggles', () => {
    useIde.setState({
      tabs: ['tests/duration.test.js'],
      activePath: 'tests/duration.test.js',
      buffers: { 'tests/duration.test.js': { content: 'test(', saved: 'test(' } },
      sidebarOpen: true,
      agentOpen: true,
      terminalOpen: true,
      sidebarWidth: 248,
      agentWidth: 400,
      terminalHeight: 230,
    })
    useIde.getState().toggleSidebar()
    useIde.getState().toggleAgent()
    useIde.getState().toggleTerminal()
    useIde.getState().resizeSidebar(300)
    useIde.getState().resizeAgent(360)
    useIde.getState().resizeTerminal(180)
    useIde.getState().toggleSidebar()
    useIde.getState().toggleAgent()
    useIde.getState().toggleTerminal()
    const state = useIde.getState()
    expect(state.activePath).toBe('tests/duration.test.js')
    expect(state.tabs).toEqual(['tests/duration.test.js'])
    expect(state.buffers['tests/duration.test.js']?.content).toBe('test(')
    expect(state.sidebarOpen).toBe(true)
    expect(state.agentOpen).toBe(true)
    expect(state.terminalOpen).toBe(true)
    expect(state.sidebarWidth).toBe(300)
    expect(state.agentWidth).toBe(360)
    expect(state.terminalHeight).toBe(180)
  })

  it('keeps unsaved edits when a project switch is cancelled', async () => {
    useIde.setState({
      running: false,
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: { 'a.js': { content: 'dirty', saved: 'clean' } },
      leavePrompt: null,
      projectPrompt: null,
      status: '',
    })
    const pending = useIde.getState().newProject()
    expect(useIde.getState().leavePrompt?.paths).toEqual(['a.js'])
    useIde.getState().answerLeave('cancel')
    await pending
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().buffers['a.js']?.content).toBe('dirty')
  })

  it('does not switch while the agent is running', async () => {
    useIde.setState({
      running: true,
      tabs: ['a.js'],
      activePath: 'a.js',
      buffers: {},
      status: '',
    })
    await useIde.getState().openFolder()
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().status).toContain('运行')
    useIde.setState({ running: false, status: '' })
  })

  it('forgets unsaved text when the user discards it to quit', () => {
    useIde.setState({
      buffers: { 'a.js': { content: 'dirty', saved: 'clean' } },
      closeArmed: 'a.js',
      externalToken: 1,
    })
    useIde.getState().discardUnsaved()
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'clean', saved: 'clean' })
    expect(useIde.getState().closeArmed).toBeNull()
  })

  it('saves every dirty file and then continues', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'a0', 'b.js': 'b0' })
    setWorkspace(workspace)
    useIde.setState({
      running: false,
      tabs: ['a.js', 'b.js'],
      activePath: 'a.js',
      buffers: {
        'a.js': { content: 'a1', saved: 'a0' },
        'b.js': { content: 'b1', saved: 'b0' },
      },
      leavePrompt: null,
      projectPrompt: null,
      status: '',
    })
    const pending = useIde.getState().newProject()
    expect(useIde.getState().leavePrompt?.reason).toBe('switch')
    useIde.getState().answerLeave('save')
    await viWaitForPrompt()
    expect(useIde.getState().projectPrompt?.parentLabel).toBe('浏览器预览')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a1', saved: 'a1' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b1' })
    expect(await workspace.read('a.js')).toBe('a1')
    expect(await workspace.read('b.js')).toBe('b1')
    useIde.getState().cancelProjectName()
    await pending
    expect(useIde.getState().activePath).toBe('a.js')
    replaceWithSample()
  })

  it('keeps the window when a save fails and only marks the written snapshot', async () => {
    const workspace = new MemoryWorkspace({ 'a.js': 'a0', 'b.js': 'b0' })
    workspace.write = async (path, content) => {
      if (path === 'a.js') useIde.getState().onUserEdit('a.js', 'a2')
      if (path === 'b.js') throw new Error('disk full')
      await MemoryWorkspace.prototype.write.call(workspace, path, content)
    }
    setWorkspace(workspace)
    useIde.setState({
      running: false,
      tabs: ['a.js', 'b.js'],
      activePath: 'a.js',
      buffers: {
        'a.js': { content: 'a1', saved: 'a0' },
        'b.js': { content: 'b1', saved: 'b0' },
      },
      leavePrompt: null,
      projectPrompt: null,
      status: '',
    })
    const pending = useIde.getState().newProject()
    useIde.getState().answerLeave('save')
    await pending
    expect(useIde.getState().projectPrompt).toBeNull()
    expect(useIde.getState().activePath).toBe('a.js')
    expect(useIde.getState().buffers['a.js']).toEqual({ content: 'a2', saved: 'a1' })
    expect(useIde.getState().buffers['b.js']).toEqual({ content: 'b1', saved: 'b0' })
    expect(await workspace.read('a.js')).toBe('a1')
    expect(await workspace.read('b.js')).toBe('b0')
    expect(useIde.getState().status).toContain('没保存成功')
    expect(useIde.getState().status).toContain('b.js')
    expect(useIde.getState().status).toContain('修改还在')
    replaceWithSample()
  })
})

async function viWaitForPrompt() {
  for (let i = 0; i < 20; i += 1) {
    if (useIde.getState().projectPrompt) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}
