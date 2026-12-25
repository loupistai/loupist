import type { SignalWork } from '../curation/queue'
import { profileWorkerData } from '../profile-path'
import { PrioritySemaphore } from '../../../shared/concurrency/priority-semaphore'
import { StorageWorker } from './storage-worker-client'
import { isLensLookup } from '../context/knowledge-access-policy'
import { ProjectQueue } from '../project-queue'
import type { Operation as AssetOperation } from '../asset-cache/store'
import type { Begin, Provision } from '../knowledge-operations'
import type { LensWork } from '../lens-wiki/worker'
import {
  currentWorkerEntryLayout,
  resolveWorkerThreadEntryPath
} from '../../worker-threads/worker-thread-entry-path'
import { spawnWorkerThread } from '../../worker-threads/worker-thread-spawn'
import type { WorkerThreadFactory } from '../../worker-threads/worker-thread-transport'
import type { ChartRequest } from '../../../shared/rpc-contract/chart-params'
import type { Row, BooksOperation } from './protocol'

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
          { name: 'loupist-storage', workerData: profileWorkerData(directory) }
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
export async function releaseKnowledge(directory: string) {
  await stores.get(directory)?.releaseKnowledge()
}

const maxLensWorkers = 4
type LensSend = (work: Omit<LensWork, 'scopeKey'>, signal?: AbortSignal) => Promise<unknown>

export class StorageClient {
  private readonly lifetime = new AbortController()
  private readonly profile: StorageWorker
  private readonly projects = new ProjectQueue(1024)
  private readonly knowledgeGate = new PrioritySemaphore(1)
  private readonly knowledgeWorker: StorageWorker
  private readonly chartsWorker: StorageWorker
  private readonly pending = new Set<Promise<unknown>>()
  private readonly lensWorkers: StorageWorker[]
  private readonly readers = new Map<string, number>()
  private closing?: Promise<void>

  constructor(factory: WorkerThreadFactory) {
    this.lensWorkers = Array.from(
      { length: maxLensWorkers },
      () => new StorageWorker(factory, this.lifetime.signal)
    )
    this.profile = new StorageWorker(factory, this.lifetime.signal)
    this.knowledgeWorker = new StorageWorker(factory, this.lifetime.signal)
    this.chartsWorker = new StorageWorker(factory, this.lifetime.signal)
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

  async knowledge(
    provision: Provision,
    turn: Omit<Begin, 'revoked'>,
    signal: AbortSignal,
    check: () => boolean
  ) {
    const { value } = turn.operation
    const priority = value.purpose !== 'processing' ? 0 : value.command.op === 'finish' ? 1 : 2
    const release = await this.knowledgeGate.acquire(
      priority,
      AbortSignal.any([signal, this.lifetime.signal])
    )
    try {
      const { knowledge } = await this.knowledgeWorker.call(
        { op: 'knowledge', provision, turn },
        check,
        signal
      )
      if (!knowledge) {
        throw new Error('unavailable')
      }
      return knowledge
    } finally {
      release()
    }
  }

  async releaseKnowledge() {
    if (!this.lifetime.signal.aborted) {
      await this.knowledgeWorker.release('releaseKnowledge')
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
    const result = this.projects.run(
      scopeKey,
      stop,
      async () => {
        if (!current()) {
          throw new Error('denied')
        }
        const readers = this.readers.get(scopeKey) ?? 0
        const worker =
          this.lensWorkers[(Number.parseInt(scopeKey.slice(0, 8), 16) + readers) % maxLensWorkers]
        if (!worker) {
          throw new Error('denied')
        }
        if (readOnly) {
          this.readers.set(scopeKey, readers + 1)
        }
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
          if (readOnly) {
            const left = this.readers.get(scopeKey)! - 1
            if (left) {
              this.readers.set(scopeKey, left)
            } else {
              this.readers.delete(scopeKey)
            }
          }
        }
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
      throw new Error('Storage unavailable')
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
    await awaitRetirements(
      [this.profile, this.knowledgeWorker, this.chartsWorker, ...this.lensWorkers].map((worker) =>
        worker.release('close').finally(() => worker.dispose())
      )
    )
  }
}

export async function awaitRetirements(tasks: Promise<unknown>[]) {
  const retired = await Promise.allSettled(tasks)
  const failed = retired.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }
}
