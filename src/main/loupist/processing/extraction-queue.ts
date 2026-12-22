import { lifecycle } from '../../core-desktop/lifecycle-coordinator'
import { BoundedMap } from '../../../shared/collections/bounded-map'
import type {
  WorldProcessingQueue,
  WorldProcessingOutcome,
  WorldProcessingResult
} from '../../../shared/world-processing'
import { key, requireThat } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import { ProjectQueue } from '../project-queue'
import type { binding } from './binding'

type Bound = ReturnType<typeof binding>
export type Background = {
  accepted(runId: string): void
  added: number
  origin: string
}
export type Extraction = {
  requestId: string
  runId: string
  stop: AbortController
  lifetime: AbortSignal
  bytes: number
  background?: Background
}
type Job = Extraction & { caller: string; grant: AbortSignal; preview: string; committing: boolean }

export function createExtractionQueue(bind: (context: WorldContext) => Bound) {
  const queue = new ProjectQueue<Job>(2048)
  const resident = new Map<string, number>()
  const history = new BoundedMap<string, WorldProcessingOutcome[]>({ maxEntries: 256 })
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
    return { active: active ?? null, queued, recent: history.get(bound.caller) ?? [] }
  }

  async function run<T>(
    { profileId, owner, worldOwner, caller, signal }: Bound,
    selected: string,
    turn: Extraction,
    extract: (beginCommit: () => void) => Promise<WorldProcessingResult<T>>,
    admission?: { prepare(): Promise<void>; failed(): Promise<void> }
  ) {
    const size = (resident.get(profileId) ?? 0) + turn.bytes
    requireThat(size <= 32 * 1024 * 1024 && queue.entries(owner).length < 2048, 'busy')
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
      lifecycle.assertOpen()
      turn.lifetime.throwIfAborted()
      job.committing = true
      changed()
    }
    const { lifetime } = turn
    lifetime.addEventListener('abort', changed, { once: true })
    const { background, runId } = turn
    let status: WorldProcessingOutcome['status'] = 'failed'
    let admitted = false
    const release = lifecycle.register({
      inspect: () =>
        job.committing
          ? [{ severity: 'hard-safety', code: 'draft-commit' }]
          : [
              {
                severity: 'confirm-interrupt',
                code: 'extraction',
                label: job.runId.slice(0, 8),
                id: job.runId
              }
            ],
      interrupt: () => {
        if (!job.committing) {
          job.stop.abort()
        }
      }
    })
    resident.set(profileId, size)
    try {
      const result = queue.run(owner, lifetime, () => extract(beginCommit), job, admission)
      admitted = queue.entries(owner).some((entry) => entry.meta === job)
      changed()
      const outcome = await result
      const state = outcome.state.status
      status =
        state === 'completed' || state === 'no_evidence'
          ? 'completed'
          : state === 'unknown' || state === 'unavailable' || state === 'cancelled'
            ? state
            : 'failed'
      return outcome
    } catch (error) {
      if (lifetime.aborted) {
        status = 'cancelled'
      } else if (
        error instanceof Error &&
        (error.message === 'stale' || error.message === 'unavailable')
      ) {
        status = error.message
      }
      throw error
    } finally {
      const remaining = resident.get(profileId)! - turn.bytes
      if (remaining) {
        resident.set(profileId, remaining)
      } else {
        resident.delete(profileId)
      }
      release()
      if (admitted && background && !signal.aborted) {
        const recent = history.get(caller) ?? []
        history.set(caller, [
          { runId, preview, status, added: background.added },
          ...recent.slice(0, 99)
        ])
      }
      lifetime.removeEventListener('abort', changed)
      changed()
    }
  }

  return {
    clearHistory: () => history.clear(),
    entries: (owner: string) => queue.entries(owner),
    cancel: (context: WorldContext, requestId: string) =>
      stopTurn(bind(context), (job) => job.requestId === requestId),
    async cancelChat(context: WorldContext, session: string, runId: string) {
      const origin = key('world.chat', session)
      await stopTurn(
        bind(context),
        (job) => job.runId === runId && job.background?.origin === origin
      )
      return { status: 'cancelled', runId }
    },
    activity,
    onQueueChanged,
    run
  }
}
