import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import { getDefaultSettings } from '../../../shared/orca-profiles/constants'
import * as hookControls from '../../agent-hooks/installation/managed-agent-hook-controls'
import {
  getMacOsManagedPreferencesPaths,
  LINUX_MANAGED_POLICY_PATH,
  MACOS_MANAGED_PREFERENCES_BUNDLE_ID,
  missingMacOsManagedPolicy,
  WINDOWS_MANAGED_POLICY_REG_KEY
} from '../../orca-profiles/managed-policy/managed-policy-paths'
import { RuntimeClientSettingsController } from '../../runtime/client/settings/runtime-client-settings'
import { configureDevProfileHome } from './dev-profile-home'

const setPathSpy = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({
  app: {
    setPath: setPathSpy
  }
}))

vi.mock('../../claude/agent-view/agent-view-service', () => ({
  getClaudeAgentViewService: () => ({ reconcile: vi.fn().mockResolvedValue(undefined) })
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  setPathSpy.mockReset()
})

describe('Phase 0 P2 isolation cleanups', () => {
  it('binds managed policy identifiers and fail-closed MDM checks to the product identity', () => {
    expect(MACOS_MANAGED_PREFERENCES_BUNDLE_ID).toBe(product.id)
    expect(MACOS_MANAGED_PREFERENCES_BUNDLE_ID).toBe('ai.loupist.desktop')
    expect(getMacOsManagedPreferencesPaths('alice')).toEqual([
      '/Library/Managed Preferences/ai.loupist.desktop.plist',
      '/Library/Managed Preferences/alice/ai.loupist.desktop.plist'
    ])
    expect(WINDOWS_MANAGED_POLICY_REG_KEY).toBe('HKLM\\SOFTWARE\\Policies\\Loupist')
    expect(LINUX_MANAGED_POLICY_PATH).toBe('/etc/loupist/managed-policy.json')
    expect(
      missingMacOsManagedPolicy(['/Library/Managed Preferences/ai.loupist.desktop.plist']).status
    ).toBe('invalid')
  })

  it('creates missing dev profile home dir on disk and scrubs ambient socket env vars', () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'loupist-dev-home-'))
    vi.stubEnv('ORCA_RUNTIME_SOCKET', '/tmp/live-orca.sock')
    vi.stubEnv('HOME', '/Users/should-not-leak')
    try {
      configureDevProfileHome(profileDir)
      const expectedHome = join(profileDir, 'home')
      expect(existsSync(expectedHome)).toBe(true)
      expect(statSync(expectedHome).isDirectory()).toBe(true)
      expect(setPathSpy).toHaveBeenCalledWith('home', expectedHome)
      expect(process.env.HOME).toBe(expectedHome)
      expect(process.env.ORCA_RUNTIME_SOCKET).toBeUndefined()
    } finally {
      rmSync(profileDir, { recursive: true, force: true })
    }
  })

  it('skips managed hook removal and reconciliation in isolated desktop profiles', async () => {
    let stored = getDefaultSettings('/tmp/loupist-test-home')
    const store = {
      getSettings: () => stored,
      updateSettings: (updates: Partial<typeof stored>) => {
        stored = { ...stored, ...updates }
        return stored
      },
      runDurableMutation: <T>(mutate: () => { value: T }) => Promise.resolve(mutate().value)
    }
    const controller = new RuntimeClientSettingsController(store)
    const applyHooksSpy = vi.spyOn(hookControls, 'applyAgentStatusHooksEnabled')

    await controller.update({ agentStatusHooksEnabled: false })
    await controller.mutateAgentLaunch({ type: 'availability', agent: 'codex', enabled: false })
    await vi.dynamicImportSettled()

    expect(applyHooksSpy).not.toHaveBeenCalled()
  })
})
