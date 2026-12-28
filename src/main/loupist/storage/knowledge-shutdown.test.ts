// @orca-isolated-worker -- Shutdown permanently seals both profile registries.
import { expect } from 'vitest'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import { fixture, nativeTest } from '../cold-profile.test-fixture'
import { ownDesktopAssets, shutdownLoupist } from '../lifetime'
import { profileWorkerData } from '../profile-path'
import { workerPaths } from '../test-workers.test-fixture'
import { authorized, initializeWorld } from '../world/publisher'
import { profileStorage, retireStorage } from './client'

nativeTest(
  'joins storage retirement when shutdown interrupts an active Knowledge read',
  async () => {
    const { directory, start, close } = fixture()
    const worker = spawnWorkerThread(workerPaths.storage, {
      name: 'loupist-storage',
      workerData: profileWorkerData(directory)
    })
    profileStorage(directory, () => worker)
    try {
      const ctx = start()
      await initializeWorld(ctx)
      ownDesktopAssets(async () => {
        await Promise.resolve()
        await retireStorage(directory)
      })
      // Start shutdown while the real reply is still in flight, before the queue settles it.
      const stopping = new Promise<void>((resolve) => {
        worker.prependOnceListener('message', () => resolve(shutdownLoupist()))
      })
      const read = authorized(ctx, { purpose: 'editor', scope: ctx.scope }, ctx.signal)
      await Promise.all([stopping, expect(read).rejects.toThrow()])
      expect(worker.threadId).toBe(-1)
    } finally {
      await close()
    }
  }
)
