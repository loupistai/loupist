import { storageUnavailable } from '../../../shared/loupist/domain-error'
import type { SignalWork } from '../curation/queue'
import { PrioritySemaphore } from '../../../shared/concurrency/priority-semaphore'
import { StorageWorker, awaitRetirements, storageWorkerFactory } from './storage-worker-client'
import { isLensLookup } from '../context/knowledge-access-policy'
import { ProjectQueue } from '../project-queue'
import type { Operation as AssetOperation } from '../asset-cache/store'
import { claimKnowledgeProfile } from '../../../shared/loupist/upgrade/knowledge-owner'
import { stat } from 'node:fs/promises'
import { requireThat } from '../contract'
import type { DispatchKnowledge, Provision } from '../knowledge-operations'
import type { LensWork } from '../lens-wiki/worker'
import type { WorkerThreadFactory } from '../../worker-threads/worker-thread-transport'
import type { ChartRequest } from '../../../shared/rpc-contract/chart-params'
import type { Row, BooksOperation, Operation } from './protocol'

export { awaitRetirements }

const stores = new Map<string, StorageClient>()
let stopped = false
export async function shutdownStorage() {
  stopped = true
  await awaitRetirements(Array.from(stores.keys(), retireStorage))
}

export function profileStorage(directory: string, factory?: WorkerThreadFactory) {
  requireThat(!stopped, 'unavailable')
  const existing = stores.get(directory)
  if (existing) {
    return existing
  }
  const client = new StorageClient(factory ?? storageWorkerFactory(directory))
  stores.set(directory, client)
  return client
}
export async function retireStorage(directory: string) {
  const client = stores.get(directory)
  await client?.close()
  if (stores.get(directory) === client) {
    stores.delete(directory)
  }
}
export async function releaseKnowledge(directory: string) {
  await stores.get(directory)?.releaseKnowledge()
}

type LensSend = (work: Omit<LensWork, 'scopeKey'>, signal?: AbortSignal) => Promise<unknown>

export class StorageClient {
  private readonly lifetime = new AbortController()
  private readonly profile: StorageWorker
  private readonly projects = new ProjectQueue(1024)
  private readonly knowledgeGate = new PrioritySemaphore(1)
  private readonly knowledgeWorker: StorageWorker
  private readonly chartsWorker: StorageWorker
  private readonly pending = new Set<Promise<unknown>>()
  private readonly workers: readonly StorageWorker[]
  private registration?: { directory: string; provision: Provision; signal: AbortSignal }
  private unclaimProfile?: () => void
  private closing?: Promise<void>

  constructor(factory: WorkerThreadFactory) {
    this.profile = new StorageWorker(factory, this.lifetime.signal)
    this.knowledgeWorker = new StorageWorker(factory, this.lifetime.signal)
    this.chartsWorker = new StorageWorker(factory, this.lifetime.signal)
    // Keep serial Lens work on one warm index. Concurrent calls can borrow other profile workers.
    this.workers = [
      new StorageWorker(factory, this.lifetime.signal),
      this.profile,
      this.knowledgeWorker,
      this.chartsWorker
    ]
  }

  async signals(input: SignalWork, current: () => boolean, signal: AbortSignal) {
    const reply = await this.profile.call({ op: 'curation', input }, current, signal)
    if (!reply.signals) {
      throw new Error('unavailable')
    }
    return reply.signals
  }
  async assets(input: AssetOperation, signal: AbortSignal) {
    const { assets } = await this.profile.call(
      { op: 'assets', input },
      () => !signal.aborted,
      signal
    )
    if (!assets) {
      throw new Error('Asset cache unavailable')
    }
    return assets
  }

  registerKnowledge(
    directory: string,
    provision: Provision,
    signal: AbortSignal
  ): DispatchKnowledge {
    requireThat(!this.registration && !this.lifetime.signal.aborted, 'unavailable')
    this.registration = { directory, provision, signal }
    return async (turn, live, check) => {
      const { value } = turn.operation
      const priority = value.purpose !== 'processing' ? 0 : value.command.op === 'finish' ? 1 : 2
      const { knowledge } = await this.guarded(
        { op: 'knowledge', provision, turn },
        priority,
        live,
        check
      )
      requireThat(knowledge, 'unavailable')
      return knowledge
    }
  }

  private async guarded(
    operation: Extract<Operation, { op: 'knowledge' | 'verifyLens' }>,
    priority: number,
    signal: AbortSignal,
    check: () => boolean
  ) {
    const stop = AbortSignal.any([signal, this.lifetime.signal])
    const release = await this.knowledgeGate.acquire(priority, stop)
    try {
      const registration = this.registration
      requireThat(registration?.provision === operation.provision, 'denied')
      if (!this.unclaimProfile) {
        const profile = await stat(registration.directory, { bigint: true }).catch(() => {
          requireThat(!stop.aborted && check(), 'denied')
          throw storageUnavailable('file_identity')
        })
        stop.throwIfAborted()
        this.unclaimProfile = claimKnowledgeProfile(profile)
      }
      return await this.knowledgeWorker.call(operation, check, stop)
    } finally {
      release()
    }
  }

  private unclaim() {
    this.unclaimProfile?.()
    this.unclaimProfile = undefined
    this.registration = undefined
  }

  async releaseKnowledge() {
    if (this.closing) {
      return this.closing
    }
    const release = await this.knowledgeGate.acquire(0)
    try {
      if (this.closing) {
        return this.closing
      }
      await this.knowledgeWorker.release('releaseKnowledge')
      this.unclaim()
    } catch (error) {
      if (this.closing) {
        return this.closing
      }
      throw error
    } finally {
      release()
    }
  }

  lens(work: LensWork, current: () => boolean, signal: AbortSignal) {
    return this.lensTurn(
      work.scopeKey,
      current,
      signal,
      (send) => send(work),
      work.maintenance
        ? ['scan', 'prepare'].includes(work.maintenance.op)
        : isLensLookup(work.request) ||
            ['activeRules', 'hasContent', 'hasEnabledChecks', 'export'].includes(
              work.request.action
            )
    )
  }

  async lensTurn<T>(
    scopeKey: string,
    current: () => boolean,
    signal: AbortSignal,
    run: (send: LensSend, signal: AbortSignal) => Promise<T>,
    readOnly = false
  ): Promise<T> {
    const stop = AbortSignal.any([signal, this.lifetime.signal])
    const registration = this.registration
    const result = this.projects.run(
      scopeKey,
      stop,
      async () => {
        if (!current()) {
          throw new Error('denied')
        }
        return run(async (work, live = stop) => {
          const worker = this.workers.reduce((best, next) => (next.load < best.load ? next : best))
          const active = registration ? AbortSignal.any([live, registration.signal]) : live
          return worker.lens({ ...work, scopeKey }, current, live, active, async (proof) => {
            if (!registration) {
              return false
            }
            const { approved } = await this.guarded(
              { op: 'verifyLens', provision: registration.provision, proof },
              0,
              active,
              current
            )
            return approved === true
          })
        }, stop)
      },
      undefined,
      undefined,
      readOnly
    )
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
      throw storageUnavailable('worker_reply')
    }
    return books
  }
  async watchCharts(scope: string, ids: string[], current: () => boolean) {
    const { chart } = await this.chartsWorker.call({ op: 'watchCharts', scope, ids }, current)
    if (!chart?.summaries) {
      throw new Error('Chart unavailable')
    }
    return new Map(chart.summaries.map((row) => [row.id, row]))
  }
  async chart(
    scope: string,
    request: ChartRequest,
    author: 'user' | 'agent',
    current: () => boolean,
    signal?: AbortSignal
  ) {
    const { chart } = await this.chartsWorker.call(
      { op: 'chart', scope, request, author },
      current,
      signal
    )
    if (!chart) {
      throw new Error('Chart unavailable')
    }
    return chart
  }
  async read(row: Row, current: () => boolean, signal?: AbortSignal) {
    const result = await this.profile.call({ ...row, op: 'read' }, current, signal)
    if (!result.row) {
      throw storageUnavailable('worker_reply')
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
      throw storageUnavailable('worker_reply')
    }
    return { version: result.row.version, body }
  }

  close() {
    return (this.closing ??= this.drain())
  }

  private async drain() {
    this.lifetime.abort()
    await Promise.allSettled(this.pending)
    await awaitRetirements(
      this.workers.map((worker) => worker.release('close').finally(() => worker.dispose()))
    )
    this.unclaim()
  }
}
