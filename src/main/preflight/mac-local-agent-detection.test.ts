import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { detectInstalledAgentsWithShellPathHydration } from './installed-agent-detection'
import { _resetHydrateShellPathCache } from '../startup/shell-environment/hydrate-shell-path'

it.skipIf(process.platform === 'win32')(
  'discovers agents on the login shell PATH during a background launch',
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'agent-detection-'))
    try {
      vi.stubEnv('HOME', home)
      vi.stubEnv('SHELL', join(home, 'shell'))
      vi.stubEnv('PATH', '/usr/bin:/bin')
      writeFileSync(
        join(home, 'shell'),
        '#!/bin/sh\nprintf "__ORCA_SHELL_PATH__%s__ORCA_SHELL_PATH__" "$HOME"\n',
        { mode: 0o700 }
      )
      for (const name of ['pi', 'opencode', 'agy']) {
        writeFileSync(join(home, name), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
      }
      vi.stubEnv('ORCA_BACKGROUND_LAUNCH', '1')
      _resetHydrateShellPathCache()
      expect(await detectInstalledAgentsWithShellPathHydration()).toEqual(
        expect.arrayContaining(['pi', 'opencode', 'antigravity'])
      )
      expect(process.env.PATH?.split(':')[0]).toBe(home)
    } finally {
      _resetHydrateShellPathCache()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  }
)
