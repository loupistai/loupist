import { StorageWorker } from './storage-worker-client'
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
export async function releaseKnowledge(directory: string) {
  await stores.get(directory)?.releaseKnowledge()
}

const maxLensWorkers = 4
type LensSend = (work: Omit<LensWork, 'scopeKey'>, signal?: AbortSignal) => Promise<unknown>

export class StorageClient {
  private readonly lifetime = new AbortController()
  private readonly profile: StorageWorker
  private readonly projects = new ProjectQueue(128)
  private readonly pending = new Set<Promise<unknown>>()
  private readonly lensWorkers: StorageWorker[]
  private closing?: Promise<void>

  constructor(factory: WorkerThreadFactory) {
    this.lensWorkers = Array.from(
      { length: maxLensWorkers },
      () => new StorageWorker(factory, this.lifetime.signal)
    )
    this.profile = new StorageWorker(factory, this.lifetime.signal)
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
    const { knowledge } = await this.profile.call(
      { op: 'knowledge', provision, turn },
      check,
      signal
    )
    if (!knowledge) {
      throw new Error('unavailable')
    }
    return knowledge
  }

  async releaseKnowledge() {
    if (!this.lifetime.signal.aborted) {
      await this.profile.release('releaseKnowledge')
    }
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
      const worker = this.lensWorkers[Number.parseInt(scopeKey.slice(0, 8), 16) % maxLensWorkers]
      if (!worker) {
        throw new Error('denied')
      }
      return await run(async (work, live = stop) => {
        const reply = await worker.call({ op: 'lens', work: { ...work, scopeKey } }, current, live)
        return reply.lens
      }, stop)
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
    current: () => boolean,
    signal?: AbortSignal
  ) {
    const { chart } = await this.profile.call(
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
    await Promise.all([
      this.profile.release('close').finally(() => this.profile.dispose()),
      ...this.lensWorkers.map((worker) => worker.dispose())
    ])
  }
}
