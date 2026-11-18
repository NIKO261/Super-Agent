import { useIde } from '../model/store'
import { leaveActions, leaveCopy, type LeaveChoice, type LeaveReason } from '../window/close-guard'
import { Button } from './ui/button'

export function WorkspaceDialogs() {
  const leave = useIde((state) => state.leavePrompt)
  const project = useIde((state) => state.projectPrompt)
  if (!leave && !project) return null
  return (
    <div className="palette-backdrop">
      {leave && (
        <LeaveSheet
          paths={leave.paths}
          reason={leave.reason}
          onLeave={(choice) => useIde.getState().answerLeave(choice)}
        />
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

export function LeaveSheet({ paths, reason, onLeave }: { paths: string[]; reason: LeaveReason; onLeave: (choice: LeaveChoice) => void }) {
  const copy = leaveCopy(reason, paths.length)
  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="leave-title">
      <h2 id="leave-title">{copy.title}</h2>
      <p>{copy.body}</p>
      <ul>
        {paths.map((path) => <li key={path}>{path}</li>)}
      </ul>
      <div className="sheet-actions">
        {leaveActions(reason).map((action) => (
          <Button
            key={action.choice}
            type="button"
            variant={action.primary ? 'default' : 'outline'}
            onClick={() => onLeave(action.choice)}
          >
            {action.label}
          </Button>
        ))}
      </div>
    </div>
  )
}
