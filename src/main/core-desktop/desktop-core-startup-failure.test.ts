// @orca-isolated-worker -- Startup failure closes process-wide admission.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ownDesktopAssets } from '../loupist/lifetime'
import {
  closeTestStores,
  createStore,
  readPersistedState,
  testState
} from '../persistence/persistence-test-harness'
import { acquireProfileStateRuntimeAdmission } from '../persistence/profile-state/access/profile-state-access'
import { worktreeRemovalLifetime } from '../workspaces/removal/worktree-removal-lifetime'
import { DesktopCore } from './desktop-core'
import { closeDesktopCoreAfterStartupFailure } from './desktop-core-startup-failure'

it('saves changes after the checkpoint and retains admission when startup teardown fails', async () => {
  testState.dir = await mkdtemp(join(tmpdir(), 'startup-failure-'))
  const owner = acquireProfileStateRuntimeAdmission(testState.dir)
  const finish = worktreeRemovalLifetime.acquirePreparation()
  try {
    const core = new DesktopCore()
    const store = createStore()
    ownDesktopAssets(async () => {
      throw new Error('storage still active')
    })
    const closing = closeDesktopCoreAfterStartupFailure(core, {
      store,
      releaseAdmission: () => owner.release()
    })
    await core.checkpointProfile(store, () => undefined)
    const theme = store.getSettings().theme === 'light' ? 'dark' : 'light'
    store.updateSettings({ theme })
    finish()
    await closing
    expect(store.isWritesFrozen()).toBe(true)
    expect(readPersistedState().settings.theme).toBe(theme)
    owner.assertActive()
  } finally {
    finish()
    await closeTestStores()
    owner.release()
    await rm(testState.dir, { recursive: true, force: true })
  }
})
