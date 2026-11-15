import { useIde } from '../model/store'
import { Button } from './ui/button'

export function WorkspaceDialogs() {
  const leave = useIde((state) => state.leavePrompt)
  const project = useIde((state) => state.projectPrompt)
  if (!leave && !project) return null
  return (
    <div className="palette-backdrop">
      {leave && (
        <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="leave-title">
          <h2 id="leave-title">这些文件还没保存</h2>
          <p>换项目会丢掉下面的修改。可以留下继续编辑，或放弃修改再继续。</p>
          <ul>
            {leave.paths.map((path) => <li key={path}>{path}</li>)}
          </ul>
          <div className="sheet-actions">
            <Button type="button" variant="outline" onClick={() => useIde.getState().answerLeave('cancel')}>留下</Button>
            <Button type="button" onClick={() => useIde.getState().answerLeave('discard')}>放弃修改</Button>
          </div>
        </div>
      )}
      {project && (
        <form
          className="sheet"
          role="dialog"
          aria-modal="true"
          aria-labelledby="project-title"
          onSubmit={(event) => {
            event.preventDefault()
            useIde.getState().submitProjectName()
          }}
        >
          <h2 id="project-title">新建项目</h2>
          <p>在「{project.parentLabel}」里创建一个空文件夹。已有的同名文件夹不会被覆盖，也不会写入示例代码。</p>
          <label className="field">
            <span>项目名</span>
            <input
              autoFocus
              value={project.value}
              aria-label="项目名"
              onChange={(event) => useIde.getState().setProjectName(event.target.value)}
            />
          </label>
          {project.error && <p className="sheet-error">{project.error}</p>}
          <div className="sheet-actions">
            <Button type="button" variant="outline" onClick={() => useIde.getState().cancelProjectName()}>取消</Button>
            <Button type="submit">创建</Button>
          </div>
        </form>
      )}
    </div>
  )
}
