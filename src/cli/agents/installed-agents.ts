import type { AgentSessionAgentAvailability } from '../../shared/agent-session/agent-discovery/agent-session-agent-availability'
import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import type { RuntimeClient } from '../runtime/client'
import { RuntimeClientError, type RuntimeCallOptions } from '../runtime/connection/types'
import { getOptionalWorktreeSelector } from '../workspace-selection/workspace-selector'
import type { TuiAgent } from '#shared/agent-launch/catalog/tui-agent'
import { TUI_AGENT_DISPLAY_NAMES } from '#shared/agent-launch/catalog/tui-agent-display-names'
import type { AgentLaunchSettings } from '#shared/agent-launch/choices/agent-launch-settings'
import type { RuntimeWorktreeRecord } from '#shared/worktree/catalog/runtime-worktree-contracts'
import { parseExecutionHostId } from '#shared/execution-host/execution-host'

type InstalledAgent = { id: TuiAgent; name: string; default: boolean }
type InstalledAgentsResult = { agents: InstalledAgent[] }

export const INSTALLED_AGENT_HANDLERS: Record<string, CommandHandler> = {
  'agent installed': async ({ flags, client, cwd, json }) => {
    const selector = await getOptionalWorktreeSelector(flags, 'worktree', cwd, client)
    const worktree = selector
      ? (
          await client.call<{ worktree: RuntimeWorktreeRecord }>('worktree.show', {
            worktree: selector,
            matchFolderWorkspaces: true
          })
        ).result.worktree
      : undefined
    const response = await readInstalledAgentsWithFallback(client, worktree)
    const { settings } = response.result
    // Launch refuses agents turned off in Settings → Agents, so they are not offered here.
    const disabled = new Set(settings?.disabledTuiAgents ?? [])
    const agents = response.result.agents
      .filter((id) => !disabled.has(id))
      .map((id) => ({
        id,
        name: TUI_AGENT_DISPLAY_NAMES[id] ?? id,
        default: settings?.defaultTuiAgent === id
      }))
    printResult<InstalledAgentsResult>({ ...response, result: { agents } }, json, formatInstalled)
  }
}

export function readInstalledAgents(
  client: RuntimeClient,
  worktree?: RuntimeWorktreeRecord,
  options?: RuntimeCallOptions
) {
  return client.call<{
    agents: TuiAgent[]
    programs?: AgentSessionAgentAvailability[]
    settings: AgentLaunchSettings | null
  }>(
    'preflight.installedAgents',
    worktree ? { worktreeId: worktree.id, worktreeHostId: worktree.hostId } : {},
    options
  )
}

// Only report the host's current observation. It says nothing about earlier launch effects.
export async function missingLaunchProgram(
  client: RuntimeClient,
  selector: string,
  agent: TuiAgent,
  runtimeId?: string | null
): Promise<string | undefined> {
  try {
    const worktree = await client.call<{ worktree: RuntimeWorktreeRecord }>(
      'worktree.show',
      {
        worktree: selector,
        matchFolderWorkspaces: true
      },
      { timeoutMs: 2000, preflightRuntimeId: runtimeId ?? undefined }
    )
    if (runtimeId && worktree._meta.runtimeId !== runtimeId) {
      return
    }
    const host = await readInstalledAgents(client, worktree.result.worktree, {
      timeoutMs: 3000,
      preflightRuntimeId: worktree._meta.runtimeId
    })
    if (host._meta.runtimeId !== worktree._meta.runtimeId) {
      return
    }
    const program = host.result.programs?.find((candidate) => candidate.agent === agent)
    if (program ? program.chatProgram === 'missing' : !host.result.agents.includes(agent)) {
      return `Loupist cannot currently find the ${agent} CLI for this workspace. Check its installation and PATH on the execution host.`
    }
  } catch {
    // A failed diagnostic must never mask the launch recovery instructions.
  }
  return undefined
}

async function readInstalledAgentsWithFallback(
  client: RuntimeClient,
  worktree?: RuntimeWorktreeRecord
) {
  try {
    return await readInstalledAgents(client, worktree)
  } catch (error) {
    if (!(error instanceof RuntimeClientError) || error.code !== 'method_not_found') {
      throw error
    }
    if (worktree && parseExecutionHostId(worktree.hostId)?.kind !== 'local') {
      throw new RuntimeClientError(
        'incompatible_runtime',
        'Update Loupist on the connected host and the workspace host to list installed agents for a workspace.'
      )
    }
    const [response, settings] = await Promise.all([
      client.call<TuiAgent[]>(
        'preflight.detectAgents',
        worktree ? { worktreeId: worktree.id, worktreeHostId: worktree.hostId } : {}
      ),
      readAgentLaunchSettings(client)
    ])
    return { ...response, result: { agents: response.result, settings } }
  }
}

async function readAgentLaunchSettings(client: RuntimeClient): Promise<AgentLaunchSettings | null> {
  try {
    return (await client.call<{ settings: AgentLaunchSettings }>('settings.getAgentLaunch')).result
      .settings
  } catch {
    // Hosts without this method still list detected agents, unfiltered.
    return null
  }
}

function formatInstalled({ agents }: InstalledAgentsResult): string {
  if (agents.length === 0) {
    return 'No enabled agent CLIs found on this host.'
  }
  return agents
    .map((agent) => `${agent.id.padEnd(20)} ${agent.name}${agent.default ? ' (default)' : ''}`)
    .join('\n')
}
