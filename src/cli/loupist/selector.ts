import type { HandlerContext } from '../dispatch/dispatch'
import {
  normalizeWorktreeSelectorForCaller,
  resolveCurrentWorktreeSelector
} from '../workspace-selection/workspace-selector'

export async function workspaceSelector(
  workspace: string | undefined,
  cwd: string,
  client: HandlerContext['client']
): Promise<string> {
  if (!workspace) {
    return resolveCurrentWorktreeSelector(cwd, client)
  }
  const selector = /^(id|folder|name|path):/.test(workspace)
    ? workspace
    : workspace.includes('::')
      ? `id:${workspace}`
      : `name:${workspace}`
  return normalizeWorktreeSelectorForCaller(selector, cwd, client)
}
