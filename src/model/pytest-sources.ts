import { isDesktop } from '../workspace/desktop'
import type { Workspace } from '../workspace/types'
import { discoverPytestConfigAddopts, type PytestConfigLookup } from './pytest-loop'
import { pytestInvocationArgs, pytestWorkingDirectory, type PytestLoopSources } from './verification'

/**
 * addopts pytest would actually use for this command.
 * Undefined for anything that is not a pytest invocation, and when neither
 * the environment nor a config file adds options. A read failure leaves the
 * command to be classified from its text alone.
 */
export async function loadPytestLoopSources(command: string, workspace: Workspace): Promise<PytestLoopSources | undefined> {
  const args = pytestInvocationArgs(command)
  if (args === null) return undefined
  const envAddopts = await readEnvAddopts()
  const configAddopts = await discoverPytestConfigAddopts(
    args,
    workspaceLookup(workspace),
    pytestWorkingDirectory(command),
  ).catch(() => undefined)
  if (!envAddopts && configAddopts === undefined) return undefined
  const sources: PytestLoopSources = {}
  if (envAddopts) sources.envAddopts = envAddopts
  if (configAddopts !== undefined) sources.configAddopts = configAddopts
  return sources
}

function workspaceLookup(workspace: Workspace): PytestConfigLookup {
  return {
    exists(path: string) {
      return workspace.exists(path)
    },
    async read(path: string) {
      try {
        return await workspace.read(path)
      } catch {
        return undefined
      }
    },
  }
}

/** The environment the pytest process inherits. Empty means the variable is unset. */
async function readEnvAddopts(): Promise<string | undefined> {
  if (isDesktop()) {
    try {
      const { invoke } = (await import('@tauri-apps/api/core')) as { invoke: (command: string) => Promise<string> }
      const value = await invoke('pytest_addopts')
      return value ? value : undefined
    } catch {
      return undefined
    }
  }
  const proc = (globalThis as { process?: { env?: { PYTEST_ADDOPTS?: string } } }).process
  const value = proc?.env?.PYTEST_ADDOPTS
  return value ? value : undefined
}
