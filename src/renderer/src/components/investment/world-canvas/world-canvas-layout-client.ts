import {
  computePresetLayout,
  layoutTopologySignature,
  type WorldLayoutAlgorithm,
  type WorldLayoutEdgeInput,
  type WorldLayoutNodeInput,
  type WorldLayoutPositions,
  type WorldLayoutRequest,
  type WorldLayoutResponse
} from './world-canvas-layout-protocol'

export type LayoutWorkerLike = {
  onmessage: ((event: MessageEvent<WorldLayoutResponse>) => void) | null
  onerror: ((event: ErrorEvent) => void) | null
  onmessageerror: ((event: MessageEvent) => void) | null
  postMessage: (message: WorldLayoutRequest) => void
  terminate: () => void
}

export type LayoutComputeResult =
  | { status: 'ready'; positions: WorldLayoutPositions; fromCache: boolean }
  | { status: 'cancelled' }

type PendingRequest = {
  token: number
  signature: string
  fallback: WorldLayoutPositions
  resolve: (result: LayoutComputeResult) => void
}

function defaultWorkerFactory(): LayoutWorkerLike | null {
  if (typeof Worker === 'undefined') {
    return null
  }
  return new Worker(new URL('./world-canvas-layout.worker.ts', import.meta.url), {
    type: 'module'
  })
}

/** Off-thread World layout coordinator with stale-token cancellation and LRU caching. */
export class WorldCanvasLayoutClient {
  private worker: LayoutWorkerLike | null = null
  private workerBroken = false
  private latestToken = 0
  private pending: PendingRequest | null = null
  private cache = new Map<string, WorldLayoutPositions>()
  private disposed = false
  private readonly createWorker: () => LayoutWorkerLike | null
  private readonly maxCacheEntries: number

  constructor(options?: {
    createWorker?: () => LayoutWorkerLike | null
    maxCacheEntries?: number
  }) {
    this.createWorker = options?.createWorker ?? defaultWorkerFactory
    this.maxCacheEntries = options?.maxCacheEntries ?? 24
  }

  /** Computes layout off-thread, cancelling any older pending request and returning cached results immediately. */
  compute(
    algorithm: WorldLayoutAlgorithm,
    nodes: WorldLayoutNodeInput[],
    edges: WorldLayoutEdgeInput[],
    aspect = 1.5
  ): Promise<LayoutComputeResult> {
    if (this.disposed) {
      return Promise.resolve({ status: 'cancelled' })
    }
    const token = ++this.latestToken
    if (this.pending) {
      const prior = this.pending
      this.pending = null
      prior.resolve({ status: 'cancelled' })
    }

    const signature = `${aspect}::${layoutTopologySignature(algorithm, nodes, edges)}`
    const cached = this.cache.get(signature)
    if (cached) {
      this.cache.delete(signature)
      this.cache.set(signature, cached)
      return Promise.resolve({ status: 'ready', positions: cached, fromCache: true })
    }

    const fallback = computePresetLayout(nodes, edges, algorithm)
    if (nodes.length <= 1 || this.workerBroken) {
      this.remember(signature, fallback)
      return Promise.resolve({ status: 'ready', positions: fallback, fromCache: false })
    }

    const worker = this.ensureWorker()
    if (!worker) {
      this.remember(signature, fallback)
      return Promise.resolve({ status: 'ready', positions: fallback, fromCache: false })
    }

    return new Promise((resolve) => {
      this.pending = { token, signature, fallback, resolve }
      try {
        worker.postMessage({ token, algorithm, nodes, edges, aspect })
      } catch {
        this.workerBroken = true
        this.terminateWorker()
        if (this.pending?.token === token) {
          this.pending = null
          this.remember(signature, fallback)
          resolve({ status: 'ready', positions: fallback, fromCache: false })
        }
      }
    })
  }

  /** Terminates the background worker and cancels any in-flight layout request. */
  dispose(): void {
    this.disposed = true
    this.latestToken += 1
    if (this.pending) {
      const prior = this.pending
      this.pending = null
      prior.resolve({ status: 'cancelled' })
    }
    this.terminateWorker()
  }

  private ensureWorker(): LayoutWorkerLike | null {
    if (this.worker) {
      return this.worker
    }
    try {
      const worker = this.createWorker()
      if (!worker) {
        return null
      }
      worker.onmessage = (event) => this.handleMessage(event.data)
      worker.onerror = () => this.handleWorkerFailure()
      worker.onmessageerror = () => this.handleWorkerFailure()
      this.worker = worker
      return worker
    } catch {
      this.workerBroken = true
      return null
    }
  }

  private handleMessage(response: WorldLayoutResponse): void {
    const active = this.pending
    if (!active || response.token !== this.latestToken || response.token !== active.token) {
      return
    }
    this.pending = null
    const positions = response.ok ? response.positions : active.fallback
    this.remember(active.signature, positions)
    active.resolve({ status: 'ready', positions, fromCache: false })
  }

  private handleWorkerFailure(): void {
    this.workerBroken = true
    this.terminateWorker()
    const active = this.pending
    if (active && active.token === this.latestToken) {
      this.pending = null
      this.remember(active.signature, active.fallback)
      active.resolve({ status: 'ready', positions: active.fallback, fromCache: false })
    }
  }

  private terminateWorker(): void {
    if (this.worker) {
      this.worker.onmessage = null
      this.worker.onerror = null
      this.worker.onmessageerror = null
      this.worker.terminate()
      this.worker = null
    }
  }

  private remember(signature: string, positions: WorldLayoutPositions): void {
    this.cache.delete(signature)
    this.cache.set(signature, positions)
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) {
        break
      }
      this.cache.delete(oldest)
    }
  }
}
