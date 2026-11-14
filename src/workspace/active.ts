import { MemoryWorkspace } from './memory'
import { SAMPLE_LABEL, sampleFiles } from './sample'
import type { Workspace } from './types'

let current: Workspace = new MemoryWorkspace(sampleFiles, SAMPLE_LABEL)

export function currentWorkspace(): Workspace {
  return current
}

export function setWorkspace(workspace: Workspace) {
  current = workspace
}

export function replaceWithSample() {
  current = new MemoryWorkspace(sampleFiles, SAMPLE_LABEL)
}
