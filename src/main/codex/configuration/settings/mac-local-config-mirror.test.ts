import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { syncSystemConfigIntoManagedCodexHome } from './codex-config-mirror'

vi.mock(import('../../../startup/mac-local-build'), async (original) => ({
  ...(await original()),
  macLocalBuild: true,
  macLocalQa: false
}))

it('keeps managed Codex changes private across repeated Finder syncs', () => {
  const root = mkdtempSync(join(tmpdir(), 'local-codex-'))
  try {
    const runtimeHomePath = join(root, 'managed')
    const systemHomePath = join(root, 'system')
    const runtimeConfig = join(runtimeHomePath, 'config.toml')
    const systemConfig = join(systemHomePath, 'config.toml')
    mkdirSync(runtimeHomePath)
    mkdirSync(systemHomePath)
    writeFileSync(systemConfig, 'model = "original"\n')
    const sync = () => syncSystemConfigIntoManagedCodexHome({ runtimeHomePath, systemHomePath })
    expect(sync()).toBe(true)
    expect(readFileSync(runtimeConfig, 'utf8')).toContain('model = "original"')
    writeFileSync(runtimeConfig, 'model = "local"\n')
    expect(sync()).toBe(true)
    expect(sync()).toBe(true)
    expect(readFileSync(systemConfig, 'utf8')).toBe('model = "original"\n')
    expect(readFileSync(runtimeConfig, 'utf8')).toContain('model = "local"')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
