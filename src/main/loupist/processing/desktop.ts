import { access, constants } from 'node:fs/promises'
import { z } from 'zod'
import { isTuiAgentEnabled } from '../../../shared/agent-launch/catalog/tui-agent-selection'
import { unlistedModelLabel } from '../../../shared/agent-session/options/model-catalog/model-id-label'
import { structuredModelEfforts } from '../../../shared/agent-session/options/model-catalog/structured-agent-session-discovered-model'
import { getCommitMessageAgentCapability } from '../../../shared/source-control/ai/generation/commit-message-agent-spec'
import { GROK_TEXT_TASK_ENV } from '../../grok/grok-text-task'
import { automaticRoute } from './automatic'
import { executeClaude } from './claude'
import { agentModelCatalogInputStamp } from '../../native-chat/agent-model-catalog/agent-model-catalog-input-stamp'
import { agentModelCatalogStore } from '../../native-chat/agent-model-catalog/agent-model-catalog-store'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { parsePiModelOptionId } from '../../pi/rpc/options/rpc-model-options'
import { resolveProviderExecPath } from '../../provider-process/provider-exec-path'
import { attachedCatalogLaunch } from '../../runtime/agent-session/model-catalog/structured-agent-model-catalog-wiring'
import { key, requireThat } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import { route, stripRouteCatalog } from './contract'
import {
  buildAgentRouteChoices,
  resolveAgentBinary,
  unavailable,
  validateWorldLaunchTarget
} from './desktop-agent-catalog'
import { type RawWorldModelChoice, sanitizeWorldModelEfforts } from './world-model-efforts'
import {
  executeGrokExtraction,
  executeOrcaCliExtraction,
  isolationForWorldAgent,
  WORLD_PROCESSING_AGENTS
} from './orca-agent'
import { availableAccounts, executePi } from './pi'
import type { Capability, Execution } from './processor'

async function resolveAgent(
  context: Pick<WorldContext, 'check'>,
  agent: (typeof WORLD_PROCESSING_AGENTS)[number]
): Promise<Capability> {
  try {
    context.check()
    const host = getStructuredAgentSessionHost()
    const catalog = host?.deps.modelCatalog
    const sources = host ? await attachedCatalogLaunch(host) : null
    requireThat(host && catalog && sources, 'unavailable')
    const { environment, deps } = sources
    const settings = deps.resolveAgentCommandSettings?.()
    const parsedSettings = z
      .object({ disabledTuiAgents: z.array(z.string()).optional() })
      .passthrough()
      .parse(settings ?? {})
    const disabledTuiAgents = parsedSettings.disabledTuiAgents ?? []
    requireThat(isTuiAgentEnabled(agent, disabledTuiAgents), 'unavailable')
    if (agent === 'pi') {
      requireThat(host.deps.agents.definition(agent), 'unavailable')
    }

    const query = { agent, savedOnly: true, verifiedOnly: true }
    const operation = catalog.captureRead(query)
    const signal = AbortSignal.any([
      operation.signal,
      agentModelCatalogStore.retirements.signal(agent)
    ])
    const check = () => {
      context.check()
      requireThat(
        !signal.aborted && operation.current() && getStructuredAgentSessionHost() === host,
        'stale'
      )
    }

    const resolvedEnv = await environment.resolveAgentEnvironment(agent, true)
    check()
    requireThat(resolvedEnv.PATH, 'unavailable')

    const binary = await resolveAgentBinary(agent, resolvedEnv, settings)
    if (!binary) {
      return unavailable('host')
    }

    const launchTarget = validateWorldLaunchTarget(
      agent,
      binary,
      settings?.agentDefaultEnv?.[agent]
    )
    if (!launchTarget.ok) {
      return unavailable(launchTarget.reason)
    }

    const recommend = (choices: Capability['choices']) => {
      const listing = catalog.snapshot({ ...query, operation, requireFreshListing: true })
      if (listing.unavailable || listing.origin === 'unknown') {
        return
      }
      const ids = new Set(listing.models.map((row) => row.id))
      return automaticRoute(choices.filter((choice) => ids.has(choice.option ?? choice.model)))
    }

    if (agent === 'pi') {
      await access(resolveProviderExecPath(), constants.X_OK)
      const accounts = availableAccounts(binary.env)
      if (!accounts.size) {
        return unavailable('account')
      }
      const listing = await catalog.prepareSaved({ ...query, operation })
      check()
      if (listing.unavailable) {
        return unavailable(listing.unavailable.reason === 'notSignedIn' ? 'account' : 'host')
      }
      if (listing.origin === 'unknown') {
        return unavailable('model')
      }
      const choices = listing.models.flatMap((row) => {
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
              ...sanitizeWorldModelEfforts(agent, modelId, {
                efforts: structuredModelEfforts(row),
                ...(row.defaultEffort ? { defaultEffort: row.defaultEffort } : {}),
                ...(row.effortsKnown !== undefined ? { effortsKnown: row.effortsKnown } : {})
              })
            })
          ]
        } catch {
          return []
        }
      })
      if (!choices.length) {
        return unavailable('model')
      }
      const stamp = key(
        'processing.agent',
        agent,
        choices.map(stripRouteCatalog),
        'pi-rpc',
        binary.command,
        binary.prefixArgs,
        binary.env.PATH,
        await agentModelCatalogInputStamp({
          command: binary.command,
          cwd: process.cwd(),
          env: Object.fromEntries([...accounts.values()].map((name) => [name, binary.env[name]]))
        })
      )
      check()
      return {
        choices,
        recommended: recommend(choices),
        stamp,
        check,
        signal,
        execute: (input) => executePi(binary.command, binary.env, input)
      }
    }

    const strictListing = await catalog.prepareSaved({ ...query, operation })
    check()
    const strictModels = 'models' in strictListing ? strictListing.models : []
    const anyListing =
      strictModels.length > 0
        ? strictListing
        : catalog.snapshot({ agent, savedOnly: false, verifiedOnly: false })
    const catalogModels = 'models' in anyListing ? anyListing.models : []
    const fallbackSpec = getCommitMessageAgentCapability(agent)
    const rawModels: RawWorldModelChoice[] =
      agent === 'grok'
        ? [{ id: 'default', label: 'Default' }]
        : catalogModels.length > 0
          ? catalogModels.map((row) => ({
              id: row.id,
              label: row.label,
              efforts: structuredModelEfforts(row),
              ...(row.defaultEffort ? { defaultEffort: row.defaultEffort } : {}),
              ...(row.effortsKnown !== undefined ? { effortsKnown: row.effortsKnown } : {})
            }))
          : fallbackSpec?.models.length
            ? fallbackSpec.models.map((row) => ({
                id: row.id,
                label: row.label,
                ...(row.thinkingLevels
                  ? {
                      efforts: row.thinkingLevels.map((level) => ({
                        value: level.id,
                        label: level.label
                      }))
                    }
                  : {}),
                ...(row.defaultThinkingLevel ? { defaultEffort: row.defaultThinkingLevel } : {})
              }))
            : []

    if (!rawModels.length) {
      return unavailable(strictListing.unavailable?.reason === 'notSignedIn' ? 'account' : 'model')
    }

    const choices = buildAgentRouteChoices(agent, rawModels)

    if (!choices.length) {
      return unavailable('model')
    }

    if (agent === 'claude' && !availableAccounts(binary.env).has('anthropic')) {
      return unavailable('account')
    }
    const executionMode =
      agent === 'grok' ? 'grok-cli' : agent === 'claude' ? 'claude-sdk' : 'orca-cli'

    const stamp = key(
      'processing.agent',
      agent,
      choices.map(stripRouteCatalog),
      executionMode,
      binary.command,
      binary.prefixArgs,
      binary.env.PATH,
      await agentModelCatalogInputStamp({
        command: binary.command,
        cwd: process.cwd(),
        env: agent === 'claude' ? { ANTHROPIC_API_KEY: binary.env.ANTHROPIC_API_KEY } : {}
      })
    )
    check()

    const execute = async (input: Execution): Promise<string> => {
      if (agent === 'grok') {
        return executeGrokExtraction(
          {
            command: binary.command,
            args: [],
            prefixArgs: [],
            env: { ...binary.env, ...GROK_TEXT_TASK_ENV },
            envToDelete: []
          },
          input
        )
      }
      if (agent === 'claude') {
        requireThat(availableAccounts(binary.env).has('anthropic'), 'unavailable')
        return executeClaude(binary.command, binary.env, input)
      }
      return executeOrcaCliExtraction(agent, binary.env, input, launchTarget.executableOverride)
    }

    return {
      choices,
      recommended: recommend(choices),
      stamp,
      check,
      signal,
      execute
    }
  } catch {
    context.check()
    return unavailable('host')
  }
}

export async function processingCapabilities(
  context: Pick<WorldContext, 'check'>
): Promise<Capability> {
  const routes = await Promise.all(
    WORLD_PROCESSING_AGENTS.map((agent) => resolveAgent(context, agent))
  )
  context.check()
  const eligible = routes.filter((row) => !row.reason)
  if (!eligible.length) {
    return unavailable(routes.find((row) => row.reason === 'account')?.reason ?? 'model')
  }
  return {
    choices: eligible.flatMap((row) => row.choices),
    recommended: automaticRoute(
      eligible.flatMap((row) => (row.recommended ? [row.recommended] : []))
    ),
    stamp: key(
      'processing.routes',
      eligible.map((row) => row.stamp)
    ),
    signal: AbortSignal.any(eligible.flatMap((row) => (row.signal ? [row.signal] : []))),
    check() {
      for (const row of eligible) {
        row.check?.()
      }
    },
    execute(input) {
      const capability = eligible.find((row) =>
        row.choices.some(
          (choice) =>
            choice.agent === input.route.agent &&
            choice.option === input.route.option &&
            choice.provider === input.route.provider &&
            choice.model === input.route.model
        )
      )
      requireThat(capability, 'unavailable')
      return capability.execute(input)
    }
  }
}
