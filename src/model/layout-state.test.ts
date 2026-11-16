import { describe, expect, it } from 'vitest'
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
})
