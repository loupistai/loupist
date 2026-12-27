import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { WorldProcessingRoute } from '../../../shared/world-processing'
import { createAgentModelCatalogService } from '../../native-chat/agent-model-catalog/agent-model-catalog-service'
import {
  AgentModelCatalogStore,
  type AgentModelCatalogSuccess,
  type AgentModelCatalogProbe
} from '../../native-chat/agent-model-catalog/agent-model-catalog-store'
import type { AgentModelCatalogService } from '../../native-chat/agent-model-catalog/agent-model-catalog-service-contract'
import { setStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { resolveProcessingChoice } from '../knowledge/builtin-processing'
import { routeMatchesChoice, stripRouteCatalog } from './contract'
import { processingCapabilities } from './desktop'
import { buildAgentRouteChoices, formatExactExecutableOverride } from './desktop-agent-catalog'
import { openCodeExtractionAccount, WORLD_PROCESSING_AGENTS } from './orca-agent'

type CatalogSources = {
  environment: {
    resolveAgentEnvironment: (
      agent: string,
      cachedOnly?: boolean
    ) => Promise<Record<string, string>>
  }
  deps: {
    resolveAgentAccountHome?: () => Promise<{ variable: string; path: string }>
    resolveAgentCommandSettings?: () => {
      disabledTuiAgents?: string[]
      agentCmdOverrides?: Record<string, string>
    }
  }
}

let mockedCatalogSources: CatalogSources | null = null
let mockedCatalogOwner: {
  modelCatalog: AgentModelCatalogService
  catalogLaunchSources: () => CatalogSources | undefined
  isActive: () => boolean
} | null = null

vi.mock('../desktop-knowledge-graph', () => ({
  workspaceModelCatalogOwner: async () => mockedCatalogOwner
}))

vi.mock('../../runtime/agent-session/model-catalog/structured-agent-model-catalog-wiring', () => ({
  attachedCatalogLaunch: async () => mockedCatalogSources
}))

function createCatalogService(): AgentModelCatalogService {
  const probeListing = {
    models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', isDefault: true, efforts: [] }],
    origin: 'probe' as const,
    fetchedAt: 1
  }
  const emptyListing = { models: [], origin: 'probe' as const, fetchedAt: 1 }
  return {
    captureRead: () => {
      const controller = new AbortController()
      return { retirement: 0, controller, signal: controller.signal, current: () => true }
    },
    snapshot: () => probeListing,
    demand: async () => {},
    prepareSaved: async () => emptyListing,
    captureSource: () => Object.assign(() => true, {}),
    retireContext: () => {},
    peek: () => null,
    demandAndRead: async () => emptyListing,
    read: async () => emptyListing,
    recordLiveListing: () => {},
    prewarm: async () => {},
    stop: () => {},
    providerStarted: () => {}
  }
}

const tempDirectories: string[] = []

afterEach(async () => {
  mockedCatalogSources = null
  mockedCatalogOwner = null
  vi.unstubAllEnvs()
  setStructuredAgentSessionHost(null)
  await Promise.all(
    tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
  )
})

it('pins the exact connected model across menu changes and retires it on an account switch', async () => {
  const home = await mkdtemp(join(tmpdir(), 'loupist-world-catalog-'))
  tempDirectories.push(home)
  vi.stubEnv('ORCA_USER_DATA_PATH', home)
  let account = home
  const resolveAccountHome = async () => ({ variable: 'CODEX_HOME', path: account })
  let now = 1000
  const store = new AgentModelCatalogStore({ now: () => now })
  let inputStamp = 'verified-account'
  let models: AgentModelCatalogSuccess['models'] = []
  const probe: AgentModelCatalogProbe = async () => ({
    origin: 'probe',
    complete: true,
    models,
    configured: {}
  })
  probe.resolve = async (accountHome, cwd) => ({
    identity: { command: 'codex', cwd },
    inputStamp,
    run: () => probe(accountHome)
  })
  const service = createAgentModelCatalogService({
    store,
    getConversation: () => undefined,
    getRecord: () => undefined,
    drivesRecord: () => true,
    resolveAccountHome,
    probes: { codex: probe }
  })
  onTestFinished(() => service.stop())
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Only the host's catalog is used.
  setStructuredAgentSessionHost({ deps: { modelCatalog: service } } as never)
  mockedCatalogSources = {
    environment: {
      resolveAgentEnvironment: async () => ({ PATH: process.env.PATH ?? '', HOME: home })
    },
    deps: {
      resolveAgentAccountHome: resolveAccountHome,
      resolveAgentCommandSettings: () => ({
        disabledTuiAgents: WORLD_PROCESSING_AGENTS.filter((agent) => agent !== 'codex'),
        agentCmdOverrides: { codex: formatExactExecutableOverride(process.execPath)! }
      })
    }
  }
  const read = (refresh: boolean, preference?: WorldProcessingRoute) =>
    processingCapabilities({ check() {} }, refresh, preference)
  const list = (ids: string[]) => {
    models = ids.map((id) => ({ id, label: id, isDefault: id === ids[0], efforts: [] }))
  }
  list(['default', 'auto', 'gpt-5.5', 'gpt-5.4-mini'])
  expect((await read(false)).choices).toEqual([])
  const first = await read(true)
  expect(first.choices.map((row) => row.model)).toEqual(['gpt-5.5', 'gpt-5.4-mini'])
  const selected = first.choices[1]!
  const stamp = first.stampFor?.(selected)
  expect(stamp).toBeDefined()
  now += 16 * 60_000
  list(['gpt-5.5'])
  expect((await read(false)).choices).toEqual([])
  const idle = await read(false, selected)
  expect(idle.choices).toEqual([selected])
  expect(idle.stampFor?.(selected)).toBe(stamp)
  expect(
    (await read(false, { ...selected, option: 'unlisted', model: 'unlisted' })).choices
  ).toEqual([])
  inputStamp = 'changed-launch-inputs'
  expect((await read(false, selected)).choices).toEqual([])
  list(['gpt-5.4-mini'])
  expect((await read(true, selected)).stampFor?.(selected)).toBe(stamp)
  await writeFile(join(home, 'auth.json'), '{}')
  const replaced = (await read(true, selected)).stampFor?.(selected)
  expect(replaced).toBeDefined()
  expect(replaced).not.toBe(stamp)
  account = join(home, 'other')
  store.expireAgent('codex')
  expect((await read(false, selected)).choices).toEqual([])
  const switched = await read(true)
  expect(switched.stampFor?.(selected)).toBeDefined()
  expect(switched.stampFor?.(selected)).not.toBe(stamp)
})

it('binds OpenCode to the listed profile and strips inherited account overrides', () => {
  const bind = (managedProfileId: string) =>
    openCodeExtractionAccount(
      { kind: 'opencode', locator: { kind: 'managed', managedProfileId } },
      {
        xdg_data_home: 'wrong',
        xdg_state_home: 'wrong',
        opencode_db: 'wrong',
        opencode_auth_content: 'wrong',
        orca_data_account_provider: 'opencode'
      },
      {
        restoreOriginalEnvironment() {},
        environmentForAccount: (_, id) => ({
          XDG_DATA_HOME: `${id}/data`,
          XDG_STATE_HOME: `${id}/state`,
          OPENCODE_DB: 'opencode.db',
          OPENCODE_AUTH_CONTENT: ''
        })
      },
      'win32'
    )
  const first = bind('selected')
  expect(first.env).toEqual({
    XDG_DATA_HOME: 'selected/data',
    XDG_STATE_HOME: 'selected/state',
    OPENCODE_DB: 'opencode.db',
    OPENCODE_AUTH_CONTENT: ''
  })
  expect(bind('other').stamp).not.toBe(first.stamp)
})

function installClaudeTestHost(env: Record<string, string>): void {
  const catalog = createCatalogService()
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Test installs a minimal host exposing only deps.modelCatalog required by processingCapabilities.
  setStructuredAgentSessionHost({ deps: { modelCatalog: catalog } } as never)
  mockedCatalogSources = {
    environment: { resolveAgentEnvironment: async () => env },
    deps: {
      resolveAgentCommandSettings: () => ({
        disabledTuiAgents: WORLD_PROCESSING_AGENTS.filter((agent) => agent !== 'claude'),
        agentCmdOverrides: { claude: process.execPath }
      })
    }
  }
}

describe('desktop World processing Claude route admission', () => {
  it('withholds CLI-only Claude profiles with settings endpoint override instead of falling back to CLI', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'loupist-claude-config-'))
    tempDirectories.push(configDir)
    await writeFile(
      join(configDir, 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } }),
      'utf8'
    )

    installClaudeTestHost({
      PATH: process.env.PATH ?? '',
      HOME: configDir,
      CLAUDE_CONFIG_DIR: configDir,
      CLAUDE_CODE_OAUTH_TOKEN: 'synthetic-token'
    })

    const capability = await processingCapabilities({ check: () => {} })
    expect(capability.choices).toEqual([])
    expect(capability.reason).toBe('account')

    const beforeSend = vi.fn(async () => {})
    await expect(
      capability.execute({
        route: {
          agent: 'claude',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          isolation: 'tool-free'
        },
        prompt: 'Extract one fact.',
        signal: new AbortController().signal,
        beforeSend
      })
    ).rejects.toThrow('unavailable')
    expect(beforeSend).not.toHaveBeenCalled()
  })

  it('offers Claude only when the isolated SDK API-key route is available', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'loupist-claude-sdk-'))
    tempDirectories.push(configDir)

    installClaudeTestHost({
      PATH: process.env.PATH ?? '',
      HOME: configDir,
      CLAUDE_CONFIG_DIR: configDir,
      ANTHROPIC_API_KEY: 'sk-ant-test'
    })

    const capability = await processingCapabilities({ check: () => {} })
    expect(capability.reason).toBeUndefined()
    expect(capability.choices).toEqual([
      expect.objectContaining({
        agent: 'claude',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        isolation: 'tool-free'
      })
    ])
    expect(capability.choices[0]?.efforts).toBeUndefined()
  })
})

describe('World processing model effort catalog and resolution', () => {
  it('matches stripped persisted preferences against catalog choices and validates requested efforts', () => {
    const choices = buildAgentRouteChoices('codex', [
      {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3 Astra',
        efforts: [
          { value: 'low', label: 'Low' },
          { value: 'high', label: 'High' }
        ],
        defaultEffort: 'low',
        effortsKnown: true
      }
    ])
    const resolved = resolveProcessingChoice(choices, 'codex', 'gpt-6.3-astra', 'high')
    assert(resolved && resolved !== 'unset')
    expect(resolved).toEqual({
      agent: 'codex',
      provider: 'openai',
      model: 'gpt-6.3-astra',
      option: 'gpt-6.3-astra',
      label: 'GPT-6.3 Astra',
      isolation: 'read-only-sandbox',
      effort: 'high'
    })
    expect(resolved.efforts).toBeUndefined()
    expect(resolved.defaultEffort).toBeUndefined()
    expect(routeMatchesChoice(resolved, choices[0]!)).toBe(true)
    expect(routeMatchesChoice(stripRouteCatalog(choices[0]!), choices[0]!)).toBe(true)
    expect(routeMatchesChoice({ ...resolved, effort: 'max' }, choices[0]!)).toBe(false)
    expect(() => resolveProcessingChoice(choices, 'codex', 'gpt-6.3-astra', 'max')).toThrow(
      'unknown_effort'
    )
    expect(() => resolveProcessingChoice(choices, 'off', 'off', 'high')).toThrow('invalid_request')
  })

  it('discovers models on cold boot without a structured chat host and rejects stale owners', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'loupist-cold-catalog-'))
    tempDirectories.push(configDir)
    let active = true
    const catalog = createCatalogService()
    setStructuredAgentSessionHost(null)
    mockedCatalogOwner = {
      modelCatalog: catalog,
      catalogLaunchSources: () =>
        active
          ? {
              environment: {
                resolveAgentEnvironment: async () => ({
                  PATH: process.env.PATH ?? '',
                  HOME: configDir,
                  CLAUDE_CONFIG_DIR: configDir,
                  ANTHROPIC_API_KEY: 'sk-ant-cold'
                })
              },
              deps: {
                resolveAgentCommandSettings: () => ({
                  disabledTuiAgents: WORLD_PROCESSING_AGENTS.filter((agent) => agent !== 'claude'),
                  agentCmdOverrides: { claude: process.execPath }
                })
              }
            }
          : undefined,
      isActive: () => active
    }

    const capability = await processingCapabilities({ check: () => {} })
    expect(capability.reason).toBeUndefined()
    expect(capability.choices).toEqual([
      expect.objectContaining({
        agent: 'claude',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6'
      })
    ])

    active = false
    expect(() => capability.check?.()).toThrow('stale')
    const retired = await processingCapabilities({ check: () => {} })
    expect(retired.choices).toEqual([])
    expect(retired.reason).toBe('host')
  })
})
