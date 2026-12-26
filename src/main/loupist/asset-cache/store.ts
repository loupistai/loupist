import { WorkerThreadRequestQueue } from '../../worker-threads/worker-thread-request-queue'
import type { WorkerThreadFactory } from '../../worker-threads/worker-thread-transport'

export type CacheKey = { scope: string; query: string }

export type Observation = {
  kind: 'candidates' | 'miss' | 'invalidated'
  at: number
  until: number
  raw: string | null
}
export type Stored = Observation & { revision: number }

export type Update = { query: string; observation: Observation; expected?: number }
export type LocalHint = {
  name: string
  ticker: string
  mic: string
  source: string
  figi?: string
  isin?: string
}
export type HintOperation = {
  op: 'hints'
  scope: string
  items?: LocalHint[]
  bucket?: string
  cooldown?: number
}
export type Operation =
  | { op: 'issuers'; terms: string[] }
  | HintOperation
  | { op: 'readBatch'; scope: string; queries: string[] }
  | (CacheKey & { op: 'history'; before: number })
  | { op: 'append'; scope: string; updates: Update[]; independent?: boolean }
export type Request = { id: number; cancelled?: Int32Array } & (Operation | { op: 'close' })
export type CacheRead = { rows: Stored[]; evicted?: number }
export type Reply = { retryAt?: number; id: number; rows?: Stored[]; batch?: CacheRead[] }

export type AssetStorage = Pick<AssetStore, 'request' | 'close'>
export class AssetStore {
  private readonly queue: WorkerThreadRequestQueue<Request, Reply>

  constructor(factory: WorkerThreadFactory) {
    this.queue = new WorkerThreadRequestQueue({
      factory,
      idleTeardownMs: 600_000,
      maxConsecutiveDeaths: 2,
      queueCap: { maxQueuedCalls: 1024, describeFull: () => 'Asset cache busy' },
      awaitRetirement: true,
      onUnavailable: () => {},
      createUnavailableError: () => new Error('Asset cache unavailable'),
      describeTimeout: () => 'Asset cache timeout',
      describeExit: () => 'Asset cache worker exited',
      describeCrashLoop: () => 'Asset cache worker unavailable'
    })
  }

  async request(
    input: Operation,
    signal: AbortSignal
  ): Promise<{ rows: Stored[]; batch?: CacheRead[]; retryAt?: number }> {
    const cancelled = input.op === 'append' ? new Int32Array(new SharedArrayBuffer(4)) : undefined
    const cancel = () => {
      if (cancelled) {
        Atomics.store(cancelled, 0, 1)
      }
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const reply = await this.queue.dispatch(
        (id) => ({ id, ...input, cancelled }),
        60_000,
        signal,
        undefined,
        true
      )
      signal.throwIfAborted()
      if (!reply.rows) {
        throw new Error('Asset cache unavailable')
      }
      return { rows: reply.rows, batch: reply.batch, retryAt: reply.retryAt }
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  async close() {
    try {
      await this.queue.dispatch(
        (id) => ({ id, op: 'close' }),
        60_000,
        undefined,
        undefined,
        false,
        true
      )
    } catch {
      // The idle worker may have exited.
    } finally {
      this.queue.dispose()
      await this.queue.retired()
    }
  }
}
