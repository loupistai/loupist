// @orca-isolated-worker -- Shutdown permanently seals the profile registry.
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import { shutdownLoupist } from '../lifetime'
import { profileWorkerData } from '../profile-path'
import { workerPaths } from '../test-workers.test-fixture'
import { workerDirectory } from '../worker-directory.test-fixture'
import { profileStorage, retireStorage } from './client'

function start() {
  const directory = workerDirectory('retire-')
  const worker = spawnWorkerThread(workerPaths.storage, {
    name: 'loupist-storage',
    workerData: profileWorkerData(directory)
  })
  const storage = profileStorage(directory, () => worker)
  const terminate = worker.terminate.bind(worker)
  return {
    directory,
    worker,
    storage,
    async clean() {
      await terminate()
      await rm(directory, { recursive: true, force: true })
    }
  }
}

it('blocks reuse after failed termination and still drains other profiles on shutdown', async () => {
  const failed = start()
  const other = start()
  const row = { family: 'views' as const, scope: 'b'.repeat(64) }
  const live = () => true
  try {
    await Promise.all([failed.storage.read(row, live), other.storage.read(row, live)])
    failed.worker.terminate = async () => {
      throw new Error('still running')
    }
    const redacted = {
      message: 'Storage unavailable',
      details: { reason: 'storage_unavailable', stage: 'worker_retirement' }
    }
    await expect(retireStorage(failed.directory)).rejects.toMatchObject(redacted)
    expect(failed.worker.threadId).not.toBe(-1)
    expect(profileStorage(failed.directory)).toBe(failed.storage)
    await expect(failed.storage.read(row, live)).rejects.toThrow()
    await expect(shutdownLoupist()).rejects.toMatchObject(redacted)
    expect(other.worker.threadId).toBe(-1)
    expect(() => profileStorage(other.directory)).toThrow()
  } finally {
    await Promise.all([failed.clean(), other.clean()])
  }
})
