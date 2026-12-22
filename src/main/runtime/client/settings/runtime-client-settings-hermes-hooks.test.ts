import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import product from '../../../../shared/app-lifecycle/identity/loupist-product.json'
import { getDefaultSettings } from '../../../../shared/orca-profiles/constants'
import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'
import { HERMES_PLUGIN_NAME } from '../../../hermes/hermes-managed-plugin-source'
import * as hookControls from '../../../agent-hooks/installation/managed-agent-hook-controls'
import { RuntimeClientSettingsController } from './runtime-client-settings'

const detectCli = vi.hoisted(() => vi.fn())

vi.mock('../../../claude/agent-view/agent-view-service', () => ({
  getClaudeAgentViewService: () => ({ reconcile: vi.fn().mockResolvedValue(undefined) })
}))
// Only the CLI lookup is faked: the real reconcile and Hermes installer write the plugin.
vi.mock('../../../agent-hooks/installation/local-agent-cli-presence', () => ({
  detectLocalManagedAgentCliPresence: detectCli
}))

describe('saving Hermes Arguments', () => {
  const integration = product.providerHomeIntegrationEnabled
  const originalHermesHome = process.env.HERMES_HOME
  let root = ''

  afterEach(() => {
    product.providerHomeIntegrationEnabled = integration
    if (originalHermesHome === undefined) {
      delete process.env.HERMES_HOME
    } else {
      process.env.HERMES_HOME = originalHermesHome
    }
    rmSync(root, { recursive: true, force: true })
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  /** A Hermes home with an empty `work` profile, and a store holding default settings. */
  function setup() {
    root = mkdtempSync(join(tmpdir(), 'orca-hermes-arguments-'))
    process.env.HERMES_HOME = root
    const work = join(root, 'profiles', 'work')
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'config.yaml'), 'model: x\n')
    detectCli.mockResolvedValue({ hermes: { state: 'found' } })
    let stored: GlobalSettings = getDefaultSettings('/home/user')
    const store = {
      getSettings: () => stored,
      updateSettings: (updates: Partial<GlobalSettings>) => {
        stored = { ...stored, ...updates }
        return stored
      },
      runDurableMutation: <T>(mutate: () => { value: T }) => Promise.resolve(mutate().value)
    }
    return { work, controller: new RuntimeClientSettingsController(store) }
  }

  it('leaves a selected Hermes profile untouched when saving Loupist settings', async () => {
    const { work, controller } = setup()
    await controller.update({ agentDefaultArgs: { hermes: '-p work' } })
    expect(readFileSync(join(work, 'config.yaml'), 'utf8')).toBe('model: x\n')
    expect(existsSync(join(work, 'plugins'))).toBe(false)
  })

  it('installs into the selected profile when provider home integration is enabled', async () => {
    product.providerHomeIntegrationEnabled = true
    const { work, controller } = setup()
    const applyHooks = vi.spyOn(hookControls, 'applyAgentStatusHooksEnabled')
    await controller.mutateAgentLaunch({
      type: 'user-arguments',
      agent: 'hermes',
      value: '-p work'
    })
    // The save does not wait for the reconcile, which lazily imports the hook installers.
    await vi.dynamicImportSettled()
    await applyHooks.mock.results[0].value
    expect(existsSync(join(work, 'plugins', HERMES_PLUGIN_NAME, '__init__.py'))).toBe(true)
    expect(readFileSync(join(work, 'config.yaml'), 'utf-8')).toContain(HERMES_PLUGIN_NAME)
  })

  it('installs the plugin when an older client saves the Arguments through settings.update', async () => {
    product.providerHomeIntegrationEnabled = true
    const { work, controller } = setup()
    await controller.update({ agentDefaultArgs: { hermes: '-p work' } })
    expect(existsSync(join(work, 'plugins', HERMES_PLUGIN_NAME, '__init__.py'))).toBe(true)
  })
})
