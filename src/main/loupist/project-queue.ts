import { admitOperation } from './write-barrier'
import { requireThat } from './contract'

type Admission = { prepare(): Promise<void>; failed(): Promise<void> }

type Turn<Meta> = {
  meta: Meta
  settled: Promise<void>
  shared: boolean
  started: boolean
  start(): void
}

export class ProjectQueue<Meta = void> {
  private readonly projects = new Map<string, Turn<Meta>[]>()

  constructor(private readonly limit: number) {}

  entries(owner: string): readonly Turn<Meta>[] {
    return this.projects.get(owner)?.slice() ?? []
  }

  async run<T>(
    owner: string,
    signal: AbortSignal,
    task: () => Promise<T>,
    meta: Meta,
    admission?: Admission,
    shared = false
  ): Promise<T> {
    return admitOperation(() => this.enqueue(owner, signal, task, meta, admission, shared))
  }

  private async enqueue<T>(
    owner: string,
    signal: AbortSignal,
    task: () => Promise<T>,
    meta: Meta,
    admission?: Admission,
    shared = false
  ): Promise<T> {
    signal.throwIfAborted()
    const queue = this.projects.get(owner) ?? []
    requireThat(queue.length < this.limit, 'queue_unavailable')
    const ready = Promise.withResolvers<void>()
    const done = Promise.withResolvers<void>()
    const turn = {
      meta,
      shared,
      started: false,
      settled: done.promise,
      start: () => ready.resolve()
    }
    const wake = () => {
      for (const item of queue) {
        if (item !== queue[0] && (!item.shared || !queue[0].shared)) {
          break
        }
        if (!item.started) {
          item.started = true
          item.start()
        }
      }
    }
    const previous = queue.at(-1)
    queue.push(turn)
    this.projects.set(owner, queue)
    if (!previous || (shared && previous.shared && previous.started)) {
      wake()
    }
    try {
      if (admission) {
        await admission.prepare()
        signal.throwIfAborted()
      }
      if (!turn.started) {
        // Resume in the submitting RPC's async context, including when cancelled out of order.
        signal.addEventListener('abort', turn.start, { once: true })
        await ready.promise
        signal.removeEventListener('abort', turn.start)
        signal.throwIfAborted()
      }
      return await task()
    } catch (error) {
      await admission?.failed()
      throw error
    } finally {
      const index = queue.indexOf(turn)
      queue.splice(index, 1)
      if (!queue.length) {
        this.projects.delete(owner)
      } else if (index === 0 || (!turn.shared && queue[0].shared)) {
        wake()
      }
      done.resolve()
    }
  }
}
