import { fromStorageFailure, workerFailure } from './failure'
import {
  currentWorkerEntryLayout,
  resolveWorkerThreadEntryPath
} from '../../worker-threads/worker-thread-entry-path'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import { profileWorkerData } from '../profile-path'
import type { LensWork } from '../lens-wiki/worker'
import type { LensProof } from '../lens-wiki/access'
import { requireThat } from '../contract'
import { LoupistDomainError, storageUnavailable } from '../../../shared/loupist/domain-error'
import { admitWork } from '../write-barrier'
import { captureActiveRpcCall } from '../../runtime/rpc/callers/active-call'
import { WorkerThreadRequestQueue } from '../../worker-threads/worker-thread-request-queue'
import type { WorkerThreadFactory } from '../../worker-threads/worker-thread-transport'
import type { Request, Reply, Operation } from './protocol'

export function storageWorkerFactory(directory: string) {
  return () =>
    spawnWorkerThread(
      resolveWorkerThreadEntryPath(currentWorkerEntryLayout(__dirname), 'loupist-worker-entry.js'),
      { name: 'loupist-storage', workerData: profileWorkerData(directory) }
    )
}

export class StorageWorker {
  private readonly queue: WorkerThreadRequestQueue<Request, Reply>
  constructor(
    factory: WorkerThreadFactory,
    private readonly lifetime: AbortSignal
  ) {
    this.queue = new WorkerThreadRequestQueue({
      factory,
      idleTeardownMs: 600_000,
      maxConsecutiveDeaths: 2,
      queueCap: { maxQueuedCalls: 1024, describeFull: () => 'Storage busy' },
      awaitRetirement: true,
      strictRetirement: true,
      onUnavailable: () => {},
      createUnavailableError: () => storageUnavailable('worker_unavailable'),
      describeTimeout: () => 'Storage timeout',
      describeExit: () => 'Storage worker exited',
      describeCrashLoop: () => 'Storage unavailable'
    })
  }
  private calls = 0
  get load() {
    return this.calls
  }
  async lens(
    work: LensWork,
    current: () => boolean,
    signal: AbortSignal,
    active: AbortSignal,
    verify: (proof: LensProof) => Promise<boolean>
  ) {
    const request = { op: 'lens', work } as const
    const reply = await this.call(request, current, signal)
    if (!reply.challenge) {
      return reply.lens
    }
    // The first turn stops before running the request. Never retry a submitted edit.
    const { proof, hash } = reply.challenge
    const approval = (await verify(proof)) ? hash : null
    const result = await this.call({ ...request, approval }, current, active)
    requireThat(!result.challenge && (!approval || (await verify(proof))), 'denied')
    return result.lens
  }
  async call(operation: Operation, authorize: () => boolean, signal?: AbortSignal) {
    this.calls++
    try {
      return await admitWork(() => this.dispatch(operation, authorize, signal))
    } finally {
      this.calls--
    }
  }
  private async dispatch(operation: Operation, authorize: () => boolean, signal?: AbortSignal) {
    // Worker callbacks may run in the RPC context that first started the shared worker.
    const withCaller = captureActiveRpcCall()
    const current = () => withCaller(authorize)
    const stop = signal ? AbortSignal.any([signal, this.lifetime]) : this.lifetime
    stop.throwIfAborted()
    if (this.queue.isRetiring) {
      await this.retired()
      stop.throwIfAborted()
    }
    const cancelled = new Int32Array(new SharedArrayBuffer(4))
    const cancel = () => Atomics.store(cancelled, 0, 1)
    stop.addEventListener('abort', cancel, { once: true })
    try {
      const result = await this.queue
        .dispatch(
          (id) => ({ ...operation, id, cancelled }),
          60_000,
          stop,
          undefined,
          true,
          false,
          () => {
            if (stop.aborted || !current()) {
              throw new LoupistDomainError('denied')
            }
          }
        )
        .catch((error: unknown) => {
          if (stop.aborted || !current()) {
            throw new LoupistDomainError('denied')
          }
          throw workerFailure(error)
        })
      if (!current() || stop.aborted) {
        throw new Error('denied')
      }
      if (result.error) {
        throw fromStorageFailure(result.error)
      }
      return result
    } finally {
      cancel()
      stop.removeEventListener('abort', cancel)
      if (this.queue.isRetiring) {
        await this.retired()
      }
    }
  }
  private async retired() {
    try {
      await this.queue.retired()
    } catch {
      throw storageUnavailable('worker_retirement')
    }
  }
  async dispose() {
    this.queue.dispose()
    await this.retired()
  }
  async release(op: 'close' | 'releaseKnowledge') {
    try {
      const result = await this.queue.dispatch(
        (id) => ({ id, op }),
        60_000,
        undefined,
        undefined,
        false,
        true
      )
      if (result.error) {
        throw fromStorageFailure(result.error)
      }
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'Worker is not running') {
        throw workerFailure(error)
      }
    } finally {
      await this.retired()
    }
  }
}

export async function awaitRetirements(tasks: Promise<unknown>[]) {
  const retired = await Promise.allSettled(tasks)
  const failed = retired.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }
}
