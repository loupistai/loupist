import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { syncSystemConfigIntoManagedCodexHome } from './codex-config-mirror'
import {
  promoteCodexRuntimeSettingsToSystem,
  snapshotCodexRuntimeSettingsBaseline
} from './config-settings-promotion'

it('keeps a system save made after planning a divergent profile edit', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orca-codex-promotion-')))
  try {
    const runtimeHomePath = join(root, 'managed')
    const systemHomePath = join(root, 'system')
    const runtimeConfig = join(runtimeHomePath, 'config.toml')
    const systemConfig = join(systemHomePath, 'config.toml')
    mkdirSync(runtimeHomePath)
    mkdirSync(systemHomePath)
    writeFileSync(runtimeConfig, 'model = "original"\n')
    writeFileSync(systemConfig, 'model = "original"\n')
    expect(snapshotCodexRuntimeSettingsBaseline(runtimeHomePath)).toBe(true)
    writeFileSync(runtimeConfig, 'model = "tab"\n')

    const homes = { runtimeHomePath, systemHomePath }
    const plan = promoteCodexRuntimeSettingsToSystem(homes)
    expect(plan?.runtimeValuesToPreserve.get('model')).toBe('"tab"')
    expect(readFileSync(systemConfig, 'utf8')).toBe('model = "original"\n')
    writeFileSync(systemConfig, 'model = "newer"\n')

    expect(syncSystemConfigIntoManagedCodexHome(homes)).toBe(true)
    expect(readFileSync(systemConfig, 'utf8')).toBe('model = "newer"\n')
    expect(readFileSync(runtimeConfig, 'utf8')).toContain('model = "newer"')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
