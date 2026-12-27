import type { RemoteServerSelection } from '../hosts/remote-server-selection'

export type CliErrorContext = {
  commandPath?: readonly string[]
  /** The `--worktree` or `--workspace` value this invocation sent; the runtime's error never echoes it. */
  worktreeSelector?: string
  workspaceFlag?: boolean
  worktreeServerFlag?: string
  /** The runtime error omits the original --repo selector. */
  repoSelector?: string
  terminalSelector?: { value: string; serverFlag?: string; environmentId?: string }
  /** `terminal close --tab`, which needs a tab as well as a live terminal. */
  terminalWholeTab?: boolean
  /** True when --environment, --pairing-code, --host runtime:, or their env vars chose a server. */
  remoteServerSelected?: boolean
  /** How --environment, --pairing-code, --host runtime: or their env vars named that server. */
  remoteServer?: RemoteServerSelection
  /** Concise orchestration failures: compact JSON plus one `error: <code>: <message>` stderr line. */
  conciseOrchestration?: boolean
}

export function workspaceFlagRecovery(
  selector: string,
  code: 'selector_ambiguous' | 'selector_not_found'
) {
  return {
    selector,
    nextSteps: [
      code === 'selector_ambiguous'
        ? 'More than one Loupist workspace matches.'
        : 'No Loupist workspace matched.',
      'Run `loupist worktree ps --json` to find folder and Git workspaces. Pass the exact ID with --workspace.'
    ]
  }
}
