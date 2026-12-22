import { parsePiModelOptionId } from '../../pi/rpc/options/rpc-model-options'
import { resolveProviderExecPath } from '../../provider-process/provider-exec-path'
import { access, constants } from 'node:fs/promises'
import { isAbsolute, posix, win32 } from 'node:path'
import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import { parseAgentCommand } from '../../../shared/agent-launch/startup/agent-command-plan'
import { unlistedModelLabel } from '../../../shared/agent-session/options/model-catalog/model-id-label'
import { getCommitMessageAgentCapability } from '../../../shared/source-control/ai/generation/commit-message-agent-spec'
import type { WorldProcessingRoute } from '../../../shared/world-processing'
import { type RawWorldModelChoice, sanitizeWorldModelEfforts } from './world-model-efforts'
import {
  resolveStructuredAgentCommandAsync,
  type StructuredAgentCommandSettings
} from '../../native-chat/agent-launch/structured-agent-command-resolution'
import { structuredAgentRuntimeMetadata } from '../../runtime/agent-session/installation/structured-agent-runtime-metadata'
import { key } from '../contract'
import { route } from './contract'
import { isolationForWorldAgent, isWorldProcessingAgent, providerForWorldAgent } from './orca-agent'
import { claudeExtractionEnvironment } from './claude'
import type { Capability } from './processor'

export type ResolvedCommand = {
  command: string
  prefixArgs: string[]
  env: Record<string, string>
}

export function unavailable(reason: NonNullable<Capability['reason']>): Capability {
  return {
    choices: [],
    stamp: key('processing.unavailable', reason),
    reason,
    async execute() {
      throw new Error('unavailable')
    }
  }
}

export function formatExactExecutableOverride(
  command: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!command || /[\0\r\n]/.test(command)) {
    return null
  }
  const pathOps = platform === 'win32' ? win32 : posix
  if (!pathOps.isAbsolute(command)) {
    return null
  }
  if (platform === 'win32' && command.includes('"')) {
    return null
  }
  const backslash = platform === 'win32' ? 'literal' : 'escape'
  const needsQuoting =
    platform === 'win32' ? /[\s']/.test(command) : /[\s"'\\|&;<>(){}[\]*?!$`#]/.test(command)
  const formatted = !needsQuoting
    ? command
    : platform === 'win32'
      ? `"${command}"`
      : `"${command.replace(/[\\"]/g, '\\$&')}"`
  const reparsed = parseAgentCommand('agent', formatted, backslash)
  if (
    !reparsed.ok ||
    reparsed.binary !== command ||
    reparsed.prefixArgs.length > 0 ||
    reparsed.env
  ) {
    return null
  }
  return formatted
}

export function validateWorldLaunchTarget(
  agent: TuiAgent,
  binary: ResolvedCommand,
  platform: NodeJS.Platform = process.platform
): { ok: true; executableOverride: string } | { ok: false; reason: 'host' | 'account' } {
  if (!isWorldProcessingAgent(agent)) {
    return { ok: false, reason: 'host' }
  }
  if (binary.prefixArgs.length > 0) {
    return { ok: false, reason: 'host' }
  }
  const executableOverride = formatExactExecutableOverride(binary.command, platform)
  if (!executableOverride) {
    return { ok: false, reason: 'host' }
  }
  if (agent === 'claude' && !claudeExtractionEnvironment(binary.env)) {
    return { ok: false, reason: 'account' }
  }
  return { ok: true, executableOverride }
}

export async function resolveAgentBinary(
  agent: TuiAgent,
  env: Record<string, string>,
  settings: StructuredAgentCommandSettings | undefined
): Promise<ResolvedCommand | null> {
  const metadata = structuredAgentRuntimeMetadata(agent)
  if (metadata?.chatProgram) {
    try {
      const resolved = await metadata.chatProgram.resolve(env, settings ?? {})
      if (isAbsolute(resolved.command)) {
        await access(resolved.command, constants.X_OK)
        return {
          command: resolved.command,
          prefixArgs: [...resolved.prefixArgs],
          env: resolved.env
        }
      }
    } catch {
      /* Fallback to generic executable lookup when structured chat program resolution misses. */
    }
  }
  const spec = getCommitMessageAgentCapability(agent)
  const fallbackName = spec?.id === 'cursor' ? 'cursor-agent' : undefined
  try {
    const { command, prefixArgs } = await resolveStructuredAgentCommandAsync(
      agent,
      settings ?? {},
      { pathEnv: env.PATH, homePath: env.HOME },
      fallbackName ? { command: fallbackName } : {}
    )
    if (isAbsolute(command)) {
      await access(command, constants.X_OK)
      return { command, prefixArgs: [...prefixArgs], env }
    }
  } catch {
    return null
  }
  return null
}

export function buildAgentRouteChoices(
  agent: TuiAgent,
  rawModels: readonly RawWorldModelChoice[]
): WorldProcessingRoute[] {
  if (!isWorldProcessingAgent(agent)) {
    return []
  }
  const isolation = isolationForWorldAgent(agent)
  const seen = new Set<string>()
  const choices: WorldProcessingRoute[] = []
  for (const row of rawModels) {
    if (seen.has(row.id)) {
      continue
    }
    seen.add(row.id)
    try {
      const provider = providerForWorldAgent(agent, row.id)
      const label = row.label?.trim() || unlistedModelLabel(agent, row.id)
      choices.push(
        route.parse({
          agent,
          provider,
          model: row.id,
          option: row.id,
          label,
          isolation,
          ...sanitizeWorldModelEfforts(agent, row.id, row)
        })
      )
    } catch {
      /* Skip model IDs that do not satisfy route schema constraints. */
    }
  }
  return choices
}

export async function extractionChoices(
  agent: TuiAgent,
  models: readonly RawWorldModelChoice[],
  accounts: ReadonlyMap<string, string>
) {
  let choices: WorldProcessingRoute[]
  if (agent === 'pi') {
    await access(resolveProviderExecPath(), constants.X_OK)
    choices = models.flatMap((row) => {
      try {
        const { provider, modelId } = parsePiModelOptionId(row.id)
        if (!accounts.has(provider)) {
          return []
        }
        return [
          route.parse({
            agent,
            provider,
            model: modelId,
            option: row.id,
            label: row.label || unlistedModelLabel(agent, modelId),
            isolation: isolationForWorldAgent(agent),
            ...sanitizeWorldModelEfforts(agent, modelId, row)
          })
        ]
      } catch {
        return []
      }
    })
  } else {
    choices = buildAgentRouteChoices(agent, models)
  }
  return choices
}
