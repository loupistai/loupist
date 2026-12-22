import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { admitWork } from '../write-barrier'
import { ProjectQueue } from '../project-queue'
import type { LensWork } from '../lens-wiki/worker'
import { captureActiveRpcCall } from '../../runtime/rpc/callers/active-call'
import { WorkerThreadRequestQueue } from '../../worker-threads/worker-thread-request-queue'
import {
  currentWorkerEntryLayout,
  resolveWorkerThreadEntryPath
} from '../../worker-threads/worker-thread-entry-path'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import type { WorkerThreadFactory } from '../../worker-threads/worker-thread-transport'
import type { ChartRequest } from '../../../shared/rpc-contract/chart-params'
import type { Request, Reply, Operation, Row, BooksOperation } from './protocol'

const stores = new Map<string, StorageClient>()
export function profileStorage(directory: string, factory?: WorkerThreadFactory) {
  const existing = stores.get(directory)
  if (existing) {
    return existing
  }
  const client = new StorageClient(
    factory ??
      (() =>
        spawnWorkerThread(
          resolveWorkerThreadEntryPath(
            currentWorkerEntryLayout(__dirname),
            'loupist-worker-entry.js'
          ),
          { name: 'loupist-storage', workerData: { directory } }
        ))
  )
  stores.set(directory, client)
  return client
}
export async function retireStorage(directory: string) {
  const client = stores.get(directory)
  try {
    await client?.close()
  } finally {
    if (stores.get(directory) === client) {
      stores.delete(directory)
    }
  }
}
class StorageWorker {
  private policies = new Map<number, () => boolean>()
  private queue: WorkerThreadRequestQueue<Request, Reply>
  constructor(
    factory: WorkerThreadFactory,
    private readonly lifetime: AbortSignal
  ) {
    this.queue = new WorkerThreadRequestQueue({
      isProgress: (message) => {
        if (!('verdict' in message) || !(message.verdict instanceof Int32Array)) {
          return false
        }
        const { id, verdict } = message
        let answer = -1
        try {
          if (this.policies.get(id)?.()) {
            answer = 1
          }
        } catch {
          answer = -1
        }
        Atomics.store(verdict, 0, answer)
        Atomics.notify(verdict, 0)
        return true
      },
      factory,
      idleTeardownMs: 60000,
      maxConsecutiveDeaths: 2,
      queueCap: { maxQueuedCalls: 128, describeFull: () => 'Storage busy' },
      awaitRetirement: true,
      onUnavailable: () => {},
      createUnavailableError: () => new Error('Storage unavailable'),
      describeTimeout: () => 'Storage timeout',
      describeExit: () => 'Storage worker exited',
      describeCrashLoop: () => 'Storage unavailable'
    })
  }
  async call(operation: Operation, authorize: () => boolean, signal?: AbortSignal) {
    return admitWork(() => this.dispatch(operation, authorize, signal))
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
    let ticket: number | undefined
    const cancel = () => Atomics.store(cancelled, 0, 1)
    stop.addEventListener('abort', cancel, { once: true })
    try {
      const result = await this.queue.dispatch(
        (id) => {
          if (!current() || stop.aborted) {
            throw new Error('denied')
          }
          ticket = id
          this.policies.set(id, () => !stop.aborted && current())
          return { ...operation, id, cancelled }
        },
        30000,
        stop,
        undefined,
        true
      )
      if (!current() || stop.aborted) {
        throw new Error('denied')
      }
      if (result.error) {
        throw new LoupistDomainError(result.error.message, result.error.code)
      }
      return result
    } finally {
      if (ticket !== undefined) {
        this.policies.delete(ticket)
      }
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
  async close() {
    try {
      await this.queue.dispatch(
        (id) => ({ id, op: 'close' }),
        30000,
        undefined,
        undefined,
        false,
        true
      )
    } catch (error) {
      // An idle worker can retire before the final close request.
      if (!(error instanceof Error) || error.message !== 'Worker is not running') {
        throw error
      }
    } finally {
      await this.dispose()
    }
  }
}

const maxLensWorkers = 32
const maxIdleLensWorkers = 2
type LensSend = (work: Omit<LensWork, 'scopeKey'>, signal?: AbortSignal) => Promise<unknown>

export class StorageClient {
  private readonly lifetime = new AbortController()
  private readonly profile: StorageWorker
  private readonly projects = new ProjectQueue(128)
  private running = 0
  private readonly pending = new Set<Promise<unknown>>()
  private readonly idle: StorageWorker[] = []
  private closing?: Promise<void>

  constructor(private readonly factory: WorkerThreadFactory) {
    this.profile = new StorageWorker(factory, this.lifetime.signal)
  }

  lens(work: LensWork, current: () => boolean, signal: AbortSignal) {
    return this.lensTurn(work.scopeKey, current, signal, (send) => send(work))
  }

  async lensTurn<T>(
    scopeKey: string,
    current: () => boolean,
    signal: AbortSignal,
    run: (send: LensSend, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const stop = AbortSignal.any([signal, this.lifetime.signal])
    const result = this.projects.run(scopeKey, stop, async () => {
      if (!current()) {
        throw new Error('denied')
      }
      if (this.running >= maxLensWorkers) {
        throw new Error('Storage busy')
      }
      // Only Lens uses this pool. Each call closes its root's index before returning.
      const worker = this.idle.pop() ?? new StorageWorker(this.factory, this.lifetime.signal)
      this.running++
      try {
        return await run(async (work, live = stop) => {
          const reply = await worker.call(
            { op: 'lens', work: { ...work, scopeKey } },
            current,
            live
          )
          return reply.lens
        }, stop)
      } finally {
        this.running--
        if (this.idle.length < maxIdleLensWorkers) {
          this.idle.push(worker)
        } else {
          await worker.dispose()
        }
      }
    })
    this.pending.add(result)
    try {
      return await result
    } finally {
      this.pending.delete(result)
    }
  }

  async programWorkspaces(current: () => boolean, backgroundOnly = false) {
    const rows = await this.programRegistrations(current, backgroundOnly)
    return [...new Set(rows.map((row) => row.workspace))]
  }
  async programRegistrations(current: () => boolean, backgroundOnly = false) {
    return (
      (await this.profile.call({ op: 'programWorkspaces', backgroundOnly }, current)).workspaces ??
      []
    )
  }
  async books(
    scope: string,
    request: BooksOperation['request'],
    policy: BooksOperation['policy'],
    current: () => boolean,
    signal: AbortSignal
  ) {
    const { books } = await this.profile.call(
      { op: 'books', scope, request, policy },
      current,
      signal
    )
    if (!books) {
      throw new Error('Storage unavailable')
    }
    return books
  }
  async watchCharts(scope: string, ids: string[], current: () => boolean) {
    const { chart } = await this.profile.call({ op: 'watchCharts', scope, ids }, current)
    if (!chart?.summaries) {
      throw new Error('Chart unavailable')
    }
    return new Map(chart.summaries.map((row) => [row.id, row]))
  }
  async chart(
    scope: string,
    request: ChartRequest,
    author: 'user' | 'agent',
    current: () => boolean
  ) {
    const { chart } = await this.profile.call({ op: 'chart', scope, request, author }, current)
    if (!chart) {
      throw new Error('Chart unavailable')
    }
    return chart
  }
  async read(row: Row, current: () => boolean) {
    const result = await this.profile.call({ ...row, op: 'read' }, current)
    if (!result.row) {
      throw new Error('Storage unavailable')
    }
    const { version, body } = result.row
    return { version, body: body && Buffer.from(body) }
  }
  async write(
    row: Row,
    expected: number,
    body: Buffer,
    current: () => boolean,
    opts?: { signal?: AbortSignal; guard?: Row & { version: number } }
  ) {
    const result = await this.profile.call(
      { ...row, op: 'write', expected, body, guard: opts?.guard },
      current,
      opts?.signal
    )
    if (!result.row) {
      throw new Error('Storage unavailable')
    }
    return { version: result.row.version, body }
  }

  close() {
    return (this.closing ??= this.drain())
  }

  private async drain() {
    this.lifetime.abort()
    await Promise.allSettled(this.pending)
    await Promise.all([
      this.profile.close(),
      ...this.idle.splice(0).map((worker) => worker.dispose())
    ])
  }
}
