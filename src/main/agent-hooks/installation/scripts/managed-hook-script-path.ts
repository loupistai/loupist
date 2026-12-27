import { join } from 'node:path'
import { homedir } from 'node:os'

export const MANAGED_HOOK_SCRIPTS_DIR_NAME = 'agent-hooks'

// Parallel Loupist instances must share one user-wide script path.
export function getSharedManagedScriptPath(scriptFileName: string): string {
  return join(homedir(), '.loupist-desktop', 'agent-hooks', scriptFileName)
}
