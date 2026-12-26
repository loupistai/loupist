import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { admitWork } from '../write-barrier'
import { captureActiveRpcCall } from '../../runtime/rpc/callers/active-call'
import { WorkerThreadRequestQueue } from '../../worker-threads/worker-thread-request-queue'
import type { WorkerThreadFactory } from '../../worker-threads/worker-thread-transport'
import type { Request, Reply, Operation } from './protocol'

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
      onUnavailable: () => {},
      createUnavailableError: () => new Error('Storage unavailable'),
      describeTimeout: () => 'Storage timeout',
      describeExit: () => 'Storage worker exited',
      describeCrashLoop: () => 'Storage unavailable'
    })
  }
  private calls = 0
  get load() {
    return this.calls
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
      await this.queue.retired()
      stop.throwIfAborted()
    }
    const cancelled = new Int32Array(new SharedArrayBuffer(4))
    const cancel = () => Atomics.store(cancelled, 0, 1)
    stop.addEventListener('abort', cancel, { once: true })
    try {
      const result = await this.queue.dispatch(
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
      if (!current() || stop.aborted) {
        throw new Error('denied')
      }
      if (result.error) {
        throw new LoupistDomainError(result.error.message, result.error.code)
      }
      return result
    } finally {
      cancel()
      stop.removeEventListener('abort', cancel)
      if (this.queue.isRetiring) {
        await this.queue.retired()
      }
    }
  }
  async dispose() {
    this.queue.dispose()
    await this.queue.retired()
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
        throw new Error(result.error.message)
      }
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'Worker is not running') {
        throw error
      }
    }
  }
}
