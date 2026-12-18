import { access, constants } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { isTuiAgentEnabled } from '../../../shared/agent-launch/catalog/tui-agent-selection'
import { unlistedModelLabel } from '../../../shared/agent-session/options/model-catalog/model-id-label'
import {
  overlayEnvironmentVariables,
  readEnvironmentVariable
} from '../../../shared/shell/launch/environment-overlay'
import { isLegacyAgentSessionAccountHome } from '../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import { antigravityChatSignIn } from '../../antigravity/antigravity-chat-account'
import { savedChatAuthIsPersonal } from '../../antigravity/antigravity-chat-auth-method'
import { AGY_HOST_SELECTION } from '../../antigravity/agy-account-selection'
import type { WorldProcessingRoute } from '../../../shared/world-processing'
import { GROK_TEXT_TASK_ENV } from '../../grok/grok-text-task'
import { hasChoice } from './selection'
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
import { sanitizeWorldModelEfforts } from './world-model-efforts'
import {
  executeGrokExtraction,
  executeOrcaCliExtraction,
  isExplicitWorldModel,
  isolationForWorldAgent,
  openCodeExtractionAccount,
  stripSingleMarkdownJsonFence,
  WORLD_PROCESSING_AGENTS
} from './orca-agent'
import { availableAccounts, executePi } from './pi'
import type { Capability, Execution } from './processor'

async function resolveAgent(
  context: Pick<WorldContext, 'check'>,
  agent: (typeof WORLD_PROCESSING_AGENTS)[number],
  refresh: boolean,
  preference?: WorldProcessingRoute
): Promise<Capability> {
  try {
    context.check()
    const host = getStructuredAgentSessionHost()
    const catalog = host?.deps.modelCatalog
    const sources = host ? await attachedCatalogLaunch(host) : null
    requireThat(host && catalog && sources, 'unavailable')
    const { environment, deps } = sources
    const settings = deps.resolveAgentCommandSettings?.()
    const { disabledTuiAgents } = z
      .object({ disabledTuiAgents: z.array(z.string()).default([]) })
      .parse(settings ?? {})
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

    const env = await environment.resolveAgentEnvironment(agent, true)
    check()
    const path = env.PATH ?? env.Path
    requireThat(path, 'unavailable')
    const resolvedEnv = overlayEnvironmentVariables(env, { PATH: path }, process.platform)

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

    let changedHome = false
    let credentialFiles: string[] | undefined
    let openCodeStamp: string | undefined
    if (agent === 'codex' || agent === 'grok') {
      const home = await deps.resolveAgentAccountHome?.(agent)
      const variable = agent === 'codex' ? 'CODEX_HOME' : 'GROK_HOME'
      if (!home || !isLegacyAgentSessionAccountHome(home) || home.variable !== variable) {
        return unavailable('account')
      }
      const user = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
      const previousHome = readEnvironmentVariable(binary.env, variable) || join(user, `.${agent}`)
      changedHome = previousHome !== home.path
      credentialFiles = [join(home.path, 'auth.json')]
      binary.env = overlayEnvironmentVariables(
        binary.env,
        { [variable]: home.path },
        process.platform
      )
    } else if (agent === 'opencode' || agent === 'opencode2') {
      const home = await deps.resolveAgentAccountHome?.(agent)
      if (!home || isLegacyAgentSessionAccountHome(home) || home.kind !== 'opencode') {
        return unavailable('account')
      }
      const bound = openCodeExtractionAccount(home, binary.env)
      binary.env = bound.env
      openCodeStamp = bound.stamp
    }
    // A headless agy launch uses its own login, never the chat-only ACP authentication override.
    if (
      agent === 'antigravity' &&
      (!savedChatAuthIsPersonal(settings?.antigravityChatAuth) ||
        antigravityChatSignIn.get().value.auth === 'signedOut')
    ) {
      return unavailable('account')
    }
    const accounts = availableAccounts(binary.env)
    if (agent === 'pi' && !accounts.size) {
      return unavailable('account')
    }
    check()
    const recheckModel =
      preference?.agent === agent ? (preference.option ?? preference.model) : undefined
    const fresh = { ...query, operation, requireFreshListing: true, recheckModel }
    if (refresh) {
      await catalog.read({
        agent,
        verifiedOnly: true,
        requireFreshListing: true,
        waitForListing: true,
        progress: false,
        deadline: Date.now() + 8000
      })
    } else if (recheckModel) {
      // Resolve current saved account and install inputs without running the model lister.
      const checked = await catalog.demandAndRead(fresh)
      if (checked.listingInProgress) {
        return unavailable('model')
      }
    } else {
      await catalog.prepareSaved(fresh)
    }
    check()
    const listing = catalog.snapshot(fresh)
    if (listing.origin === 'unknown' || listing.unavailable) {
      const failure =
        listing.unavailable ?? catalog.snapshot({ agent, operation, savedOnly: true }).unavailable
      return unavailable(!failure ? 'model' : failure.reason === 'notSignedIn' ? 'account' : 'host')
    }
    const models = listing.models.filter(
      (row) => isExplicitWorldModel(row.id) && (!row.resolvedModel || row.resolvedModel === row.id)
    )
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
    if (!choices.length) {
      return unavailable('model')
    }

    const executionMode =
      agent === 'pi'
        ? 'pi-rpc'
        : agent === 'grok'
          ? 'grok-cli'
          : agent === 'claude'
            ? 'claude-sdk'
            : 'orca-cli'
    const legacyEnv =
      agent === 'claude'
        ? { ANTHROPIC_API_KEY: binary.env.ANTHROPIC_API_KEY }
        : agent === 'pi'
          ? Object.fromEntries([...accounts.values()].map((name) => [name, binary.env[name]]))
          : {}
    const identity = [executionMode, binary.command, binary.prefixArgs, binary.env.PATH]
    const program = { command: binary.command, cwd: process.cwd() }
    const stampEnv = (env: NodeJS.ProcessEnv, files?: string[]) =>
      agentModelCatalogInputStamp({ ...program, env, credentialFiles: files })
    // Keep compatible grants only when the previously inherited home matches the listing.
    const legacy = await stampEnv(changedHome ? binary.env : legacyEnv)
    const stamp = key(
      'processing.agent',
      agent,
      choices.map(stripRouteCatalog),
      ...identity,
      openCodeStamp ? key('processing.account', legacy, openCodeStamp) : legacy
    )
    const account = agent === 'antigravity' ? AGY_HOST_SELECTION.current() : (openCodeStamp ?? null)
    const launch =
      agent === 'pi' || agent === 'claude' ? legacy : await stampEnv(binary.env, credentialFiles)
    check()
    const execute = async (input: Execution): Promise<string> => {
      if (agent === 'pi') {
        return executePi(binary.command, binary.env, input)
      }
      if (agent === 'grok') {
        return executeGrokExtraction(
          {
            command: binary.command,
            args: [],
            prefixArgs: [],
            env: { ...binary.env, ...GROK_TEXT_TASK_ENV },
            envToDelete: ['XAI_API_KEY', 'GROK_API_KEY'].filter(
              (name) => readEnvironmentVariable(binary.env, name) === undefined
            )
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
      stampFor: (choice) =>
        key('processing.route', stripRouteCatalog(choice), identity, launch, account),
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
  context: Pick<WorldContext, 'check'>,
  refresh = false,
  preference?: WorldProcessingRoute
): Promise<Capability> {
  const routes = await Promise.all(
    WORLD_PROCESSING_AGENTS.map((agent) => resolveAgent(context, agent, refresh, preference))
  )
  context.check()
  const eligible = routes.filter((row) => !row.reason)
  if (!eligible.length) {
    return unavailable(routes.find((row) => row.reason !== 'host')?.reason ?? 'host')
  }
  const matching = (route: WorldProcessingRoute) =>
    eligible.find((row) => hasChoice(row.choices, route))
  return {
    choices: eligible.flatMap((row) => row.choices),
    stampFor: (route) => matching(route)?.stampFor?.(route),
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
    async execute(input) {
      const capability = matching(input.route)
      requireThat(capability, 'unavailable')
      return stripSingleMarkdownJsonFence(await capability.execute(input))
    }
  }
}
