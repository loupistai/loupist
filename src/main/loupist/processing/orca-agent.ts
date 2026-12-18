import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import type { OpenCodeAgentSessionAccountHome } from '../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import { overlayEnvironmentVariables } from '../../../shared/shell/launch/environment-overlay'
import { parseAgentCommand } from '../../../shared/agent-launch/startup/agent-command-plan'
import { isNamingOnlyTextAgent } from '../../../shared/source-control/ai/generation/commit-message-agent-spec'
import type { WorldProcessingIsolation } from '../../../shared/world-processing'
import { runGrokTextTask } from '../../grok/grok-text-task'
import { getManagedDataAccountService } from '../../managed-data-accounts/service'
import { environmentForStructuredOpenCodeAccountHome } from '../../opencode/accounts/opencode-structured-account-home'
import { scrubOpenCodeAcpEnvironment } from '../../opencode/acp/opencode-acp-environment'
import { parsePiModelOptionId } from '../../pi/rpc/options/rpc-model-options'
import {
  resolveProviderChildEnv,
  type ProviderProcessLaunch
} from '../../provider-process/provider-process-launch'
import { runGenerationRequest } from '../../text-generation/agent-generation-request'
import { spawnSourceControlAgent } from '../../text-generation/execution/source-control-agent-launch'
import { cancelLocalGeneration } from '../../text-generation/execution/source-control-generation-lanes'
import { SOURCE_CONTROL_GENERATION_TIMEOUT_MS } from '../../text-generation/execution/source-control-generation-limits'
import { key, requireThat } from '../contract'
import type { Execution } from './processor'

export const WORLD_PROCESSING_AGENTS = [
  'claude',
  'codex',
  'antigravity',
  'grok',
  'cursor',
  'pi',
  'opencode',
  'opencode2',
  'kimi',
  'dsh',
  'jcode',
  'omp'
] as const

export type WorldProcessingAgent = (typeof WORLD_PROCESSING_AGENTS)[number]

const WORLD_PROCESSING_AGENT_SET: ReadonlySet<string> = new Set(WORLD_PROCESSING_AGENTS)

export function isWorldProcessingAgent(agent: string): agent is WorldProcessingAgent {
  return WORLD_PROCESSING_AGENT_SET.has(agent)
}

export function isExplicitWorldModel(id: string): boolean {
  return !!id && !/(?:^|\/)(?:auto|default)(?:$|[-:])/i.test(id)
}

export function openCodeExtractionAccount(
  home: OpenCodeAgentSessionAccountHome,
  base: Record<string, string>,
  managedAccounts: Parameters<
    typeof environmentForStructuredOpenCodeAccountHome
  >[1]['managedAccounts'] = getManagedDataAccountService(),
  platform = process.platform
) {
  const env = environmentForStructuredOpenCodeAccountHome(home, {
    managedAccounts,
    baseEnvironment: overlayEnvironmentVariables({}, base, platform)
  })
  scrubOpenCodeAcpEnvironment(env, process.env)
  const stamp = key(
    'processing.opencode',
    home.locator,
    env.HOME,
    env.USERPROFILE,
    env.XDG_DATA_HOME,
    env.XDG_STATE_HOME,
    env.XDG_CONFIG_HOME,
    env.OPENCODE_DB,
    env.OPENCODE_AUTH_CONTENT
  )
  return { env, stamp }
}

const TOOL_FREE_AGENTS = new Set(['pi', 'claude', 'antigravity'])

const AGENT_DEFAULT_PROVIDERS: Readonly<Record<string, string>> = {
  claude: 'anthropic',
  codex: 'openai',
  antigravity: 'antigravity',
  grok: 'xai',
  cursor: 'cursor',
  kimi: 'moonshot',
  dsh: 'deepseek',
  omp: 'omp'
}

const AGENT_ENDPOINT_ENV_KEYS: Readonly<Record<string, readonly string[]>> = {
  claude: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS'],
  pi: ['OPENAI_BASE_URL', 'OPENAI_API_BASE', 'ANTHROPIC_BASE_URL'],
  codex: ['OPENAI_BASE_URL', 'OPENAI_API_BASE', 'CODEX_API_BASE'],
  grok: ['XAI_BASE_URL', 'XAI_API_BASE', 'GROK_BASE_URL', 'GROK_API_BASE'],
  kimi: ['KIMI_BASE_URL', 'MOONSHOT_BASE_URL', 'OPENAI_BASE_URL', 'OPENAI_API_BASE'],
  dsh: ['DEEPSEEK_BASE_URL', 'OPENAI_BASE_URL', 'OPENAI_API_BASE'],
  cursor: ['CURSOR_BASE_URL', 'CURSOR_API_BASE_URL', 'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL'],
  antigravity: [
    'ANTIGRAVITY_BASE_URL',
    'GOOGLE_GEMINI_BASE_URL',
    'GEMINI_API_BASE_URL',
    'AGY_LLM_GATEWAY_URL',
    'AGY_LLM_GATEWAY_BASE_URL'
  ],
  opencode: ['OPENAI_BASE_URL', 'OPENAI_API_BASE', 'ANTHROPIC_BASE_URL'],
  opencode2: ['OPENAI_BASE_URL', 'OPENAI_API_BASE', 'ANTHROPIC_BASE_URL'],
  jcode: ['OPENAI_BASE_URL', 'OPENAI_API_BASE', 'ANTHROPIC_BASE_URL'],
  omp: ['OPENAI_BASE_URL', 'OPENAI_API_BASE', 'ANTHROPIC_BASE_URL']
}

const CLAUDE_CLOUD_REDIRECT_FLAGS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY'
] as const

function mergedWorldEnv(
  env: Readonly<Record<string, string | undefined>>,
  extraEnv: Readonly<Record<string, string | undefined>> | undefined,
  platform: NodeJS.Platform
): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const source of [env, extraEnv]) {
    for (const [k, v] of Object.entries(source ?? {})) {
      if (v === undefined) {
        continue
      }
      merged[platform === 'win32' ? k.toUpperCase() : k] = v
    }
  }
  return merged
}

/** True when env overrides the provider endpoint or redirects Claude to a cloud backend. */
export function hasUnsupportedWorldEndpoint(
  agent: TuiAgent,
  env: Readonly<Record<string, string | undefined>>,
  extraEnv?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform
): boolean {
  const effective = mergedWorldEnv(env, extraEnv, platform)
  const keys = AGENT_ENDPOINT_ENV_KEYS[agent] ?? []
  if (keys.some((key) => Boolean(effective[key]?.trim()))) {
    return true
  }
  if (agent === 'claude') {
    return CLAUDE_CLOUD_REDIRECT_FLAGS.some((flag) => {
      const value = effective[flag]?.trim().toLowerCase() ?? ''
      return value !== '' && value !== '0' && value !== 'false'
    })
  }
  return false
}

export function isolationForWorldAgent(agent: string): WorldProcessingIsolation {
  return TOOL_FREE_AGENTS.has(agent) ? 'tool-free' : 'read-only-sandbox'
}

export function providerForWorldAgent(agent: string, modelId?: string): string {
  if (agent === 'pi' && modelId) {
    try {
      return parsePiModelOptionId(modelId).provider
    } catch {
      return 'pi'
    }
  }
  if ((agent === 'opencode' || agent === 'opencode2') && modelId?.includes('/')) {
    const prefix = modelId.split('/', 1)[0]?.toLowerCase()
    if (prefix && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(prefix)) {
      return prefix
    }
  }
  return AGENT_DEFAULT_PROVIDERS[agent] ?? agent
}

// Unwraps a single outer ```json ... ``` fence without extracting arbitrary prose fragments.
export function stripSingleMarkdownJsonFence(raw: string): string {
  const trimmed = raw.trim()
  const match = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i)
  return match ? match[1].trim() : trimmed
}

export async function executeOrcaCliExtraction(
  agentId: TuiAgent,
  env: Record<string, string>,
  input: Execution,
  agentCommandOverride?: string
): Promise<string> {
  requireThat(
    agentId !== 'claude' && isWorldProcessingAgent(agentId) && !isNamingOnlyTextAgent(agentId),
    'unavailable'
  )
  requireThat(
    isExplicitWorldModel(input.route.model) && !hasUnsupportedWorldEndpoint(agentId, env),
    'unavailable'
  )
  if (agentCommandOverride !== undefined) {
    const backslash = process.platform === 'win32' ? 'literal' : 'escape'
    const parsed = parseAgentCommand(agentId, agentCommandOverride, backslash)
    requireThat(parsed.ok && parsed.prefixArgs.length === 0 && !parsed.env, 'unavailable')
  }
  input.signal.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), 'loupist-world-'))
  const laneId = randomUUID()
  const cancel = () => cancelLocalGeneration('world-extraction', cwd, laneId)
  input.signal.addEventListener('abort', cancel, { once: true })
  try {
    await input.beforeSend()
    input.signal.throwIfAborted()
    const result = await runGenerationRequest({
      params: {
        agentId,
        model: input.route.model,
        ...(input.route.effort ? { thinkingLevel: input.route.effort } : {}),
        ...(agentCommandOverride ? { agentCommandOverride } : {})
      },
      prompt: input.prompt,
      target: { kind: 'local', cwd, env, laneId },
      operation: 'world-extraction',
      spawnAgent: spawnSourceControlAgent,
      shouldExecute: () => !input.signal.aborted
    })
    input.signal.throwIfAborted()
    requireThat(result.success, 'failed')
    return result.rawOutput
  } finally {
    input.signal.removeEventListener('abort', cancel)
    await rm(cwd, { recursive: true, force: true })
  }
}

export async function executeGrokExtraction(
  launch: ProviderProcessLaunch & { prefixArgs: string[] },
  input: Execution
): Promise<string> {
  requireThat(
    launch.prefixArgs.length === 0 && isExplicitWorldModel(input.route.model),
    'unavailable'
  )
  requireThat(
    !hasUnsupportedWorldEndpoint('grok', resolveProviderChildEnv(launch, process.env)),
    'unavailable'
  )
  input.signal.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), 'loupist-world-grok-'))
  try {
    await input.beforeSend()
    input.signal.throwIfAborted()
    const { model, effort } = input.route
    return await runGrokTextTask({
      launch: {
        ...launch,
        prefixArgs: ['--model', model, ...(effort ? ['--reasoning-effort', effort] : [])]
      },
      cwd,
      prompt: input.prompt,
      sessionId: randomUUID(),
      operation: 'world-extraction',
      signal: input.signal,
      timeoutMs: SOURCE_CONTROL_GENERATION_TIMEOUT_MS
    })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
