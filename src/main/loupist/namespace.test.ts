import { homedir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from 'vitest'
import { getSharedManagedScriptPath } from '../agent-hooks/installation/scripts/managed-hook-script-path'
import { getDefaultCreateProjectParent } from '../runtime/repositories/default-create-project-parent'
import { createManagedCommandMatcher } from '../agent-hooks/installation/commands/managed-hook-command-matching'
import { hostTerminalPolicyPath } from '../daemon/admission/host-terminal-policy'

test('Loupist manages only its own hooks, terminal limits and project root', () => {
  const home = homedir()
  expect(getDefaultCreateProjectParent({})).toBe(join(home, 'loupist', 'projects'))
  expect(getSharedManagedScriptPath('codex-hook.sh')).toBe(
    join(home, '.loupist-desktop', 'agent-hooks', 'codex-hook.sh')
  )
  expect(hostTerminalPolicyPath(home, 'machine')).toContain(
    join(home, '.loupist-desktop', 'host-settings')
  )
  const matches = createManagedCommandMatcher('codex-hook.sh')
  expect(matches('/home/user/.orca/agent-hooks/codex-hook.sh')).toBe(false)
  expect(matches('/home/user/.loupist/agent-hooks/codex-hook.sh')).toBe(false)
  expect(matches('/home/user/.loupist-desktop/agent-hooks/codex-hook.sh')).toBe(true)
})
