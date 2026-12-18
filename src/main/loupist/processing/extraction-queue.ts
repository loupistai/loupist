import type { WorldProcessingQueue } from '../../../shared/world-processing'
import { requireThat } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import { ProjectQueue } from '../project-queue'
import type { binding } from './binding'

type Bound = ReturnType<typeof binding>
export type Extraction = {
  requestId: string
  runId: string
  stop: AbortController
  lifetime: AbortSignal
  approval: { revision: string; fingerprint?: string }
}
type Job = Extraction & { caller: string; grant: AbortSignal; preview: string; committing: boolean }

export function createExtractionQueue(bind: (context: WorldContext) => Bound) {
  const queue = new ProjectQueue<Job>(32)
  const listeners = new Set<(worldOwner: string) => void>()

  function onQueueChanged(listener: (worldOwner: string) => void) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function canStop(job: Job, caller: string) {
    return job.caller === caller && !job.committing && !job.lifetime.aborted
  }

  async function stopTurn({ owner, caller }: Bound, matches: (job: Job) => boolean) {
    const turn = queue.entries(owner).find(({ meta }) => canStop(meta, caller) && matches(meta))
    requireThat(turn, 'stale')
    turn.meta.stop.abort()
    await turn.settled
    return turn.meta
  }

  async function activity(
    context: WorldContext,
    cancelRunId?: string
  ): Promise<WorldProcessingQueue> {
    const bound = bind(context)
    if (cancelRunId !== undefined) {
      await stopTurn(bound, (job) => job.runId === cancelRunId)
      bound.check()
    }
    const [active, ...queued] = queue.entries(bound.owner).map(({ meta }, index) => {
      if (meta.caller !== bound.caller || meta.grant.aborted) {
        return { runId: `other-${index}`, cancellable: false }
      }
      return { runId: meta.runId, preview: meta.preview, cancellable: canStop(meta, bound.caller) }
    })
    return { active: active ?? null, queued }
  }

  async function run<T>(
    { owner, worldOwner, caller, signal }: Bound,
    selected: string,
    turn: Extraction,
    extract: (beginCommit: () => void) => Promise<T>
  ) {
    const preview = Array.from(selected.trim().replace(/\s+/gu, ' ')).slice(0, 96).join('')
    const job = { ...turn, caller, grant: signal, preview, committing: false }
    const changed = () => {
      for (const listener of listeners) {
        try {
          listener(worldOwner)
        } catch {
          // A detached observer must not interrupt an extraction or its receipt.
        }
      }
    }
    const beginCommit = () => {
      job.committing = true
      changed()
    }
    const { lifetime } = turn
    lifetime.addEventListener('abort', changed, { once: true })
    try {
      const result = queue.run(owner, lifetime, () => extract(beginCommit), job)
      changed()
      return await result
    } finally {
      lifetime.removeEventListener('abort', changed)
      changed()
    }
  }

  return {
    entries: (owner: string) => queue.entries(owner),
    cancel: (context: WorldContext, requestId: string) =>
      stopTurn(bind(context), (job) => job.requestId === requestId),
    activity,
    onQueueChanged,
    run
  }
}
