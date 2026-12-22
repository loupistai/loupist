import { admitOperation } from './write-barrier'
import { requireThat } from './contract'

type Turn<Meta> = {
  meta: Meta
  settled: Promise<void>
  start(): void
}

export class ProjectQueue<Meta = void> {
  private readonly projects = new Map<string, Turn<Meta>[]>()

  constructor(private readonly limit: number) {}

  entries(owner: string): readonly Turn<Meta>[] {
    return this.projects.get(owner)?.slice() ?? []
  }

  async run<T>(owner: string, signal: AbortSignal, task: () => Promise<T>, meta: Meta): Promise<T> {
    return admitOperation(() => this.enqueue(owner, signal, task, meta))
  }

  private async enqueue<T>(
    owner: string,
    signal: AbortSignal,
    task: () => Promise<T>,
    meta: Meta
  ): Promise<T> {
    signal.throwIfAborted()
    const queue = this.projects.get(owner) ?? []
    requireThat(queue.length < this.limit, 'queue_unavailable')
    const ready = Promise.withResolvers<void>()
    const done = Promise.withResolvers<void>()
    const turn = { meta, settled: done.promise, start: () => ready.resolve() }
    queue.push(turn)
    this.projects.set(owner, queue)
    try {
      if (queue[0] !== turn) {
        // Resume in the submitting RPC's async context, including when cancelled out of order.
        signal.addEventListener('abort', turn.start, { once: true })
        await ready.promise
        signal.removeEventListener('abort', turn.start)
        signal.throwIfAborted()
      }
      return await task()
    } finally {
      const index = queue.indexOf(turn)
      queue.splice(index, 1)
      if (!queue.length) {
        this.projects.delete(owner)
      } else if (index === 0) {
        queue[0].start()
      }
      done.resolve()
    }
  }
}
