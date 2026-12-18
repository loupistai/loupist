import { randomUUID } from 'node:crypto'
import type {
  WorldProcessingPreference,
  WorldProcessingRequest,
  WorldProcessingResult,
  WorldProcessingState
} from '../../../shared/world-processing'
import { key, requireThat } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import { ProjectQueue } from '../project-queue'
import { mentionsEndpoints } from '../world/relationship'
import { binding } from './binding'
import {
  processingDigest,
  processingPrompt,
  processingRevision,
  proposal,
  route,
  runRequest,
  stripRouteCatalog
} from './contract'
import type { ProcessingSnapshot } from './settings'

import { hasChoice, processingState, selection, type Capability } from './automatic'
export type { Capability, Execution } from './automatic'

type Extraction = {
  caller: string
  requestId: string
  runId: string
  stop: AbortController
  committing: boolean
  approval: { revision: string; fingerprint?: string }
}
type Bound = ReturnType<typeof binding>
export function createWorldProcessor(
  resolve: (context: WorldContext) => Promise<Capability>,
  configurationLifetime: (owner: string) => AbortSignal
) {
  const queue = new ProjectQueue<Extraction>(32)
  const bind = (context: WorldContext) =>
    binding(context, configurationLifetime(context.scope.owner))
  const changing = new Set<string>()

  function present(
    bound: Bound,
    snapshot: ProcessingSnapshot,
    capability: Capability,
    reviewing = false
  ): WorldProcessingState {
    bound.check()
    const running = queue.entries(bound.owner)[0]?.meta
    return processingState(
      snapshot,
      capability,
      reviewing,
      running?.caller === bound.caller && !running.stop.signal.aborted ? running : undefined
    )
  }

  async function state(context: WorldContext, runId?: string) {
    const bound = bind(context)
    const snapshot = await bound.access({ op: 'read', runId })
    return present(bound, snapshot, await resolve(context), runId !== undefined)
  }

  async function reviews(context: WorldContext, runs: string[]) {
    const bound = bind(context)
    const capability = await resolve(context)
    const states = new Map<string, WorldProcessingState>()
    for (const runId of runs) {
      const snapshot = await bound.access({ op: 'read', runId })
      states.set(runId, present(bound, snapshot, capability, true))
    }
    capability.check?.()
    return states
  }

  async function configure(
    context: WorldContext,
    input: WorldProcessingPreference | 'auto',
    expected: string
  ) {
    const parsed = input === 'auto' ? null : route.nullable().parse(input)
    const preference = parsed ? stripRouteCatalog(parsed) : null
    const bound = bind(context)
    const { owner } = bound
    requireThat(!changing.has(owner), 'conflict')
    changing.add(owner)
    try {
      const previous = await bound.access()
      const capability = await resolve(context)
      const { stamp, choices } = selection(previous, capability)
      requireThat(expected === processingRevision(previous, stamp), 'stale')
      requireThat(
        !preference || (!capability.reason && hasChoice(choices, preference)),
        'unavailable'
      )
      if (preference) {
        capability.check?.()
      }
      bound.check()
      const pending = queue.entries(owner)
      for (const { meta } of pending) {
        if (!meta.committing) {
          meta.stop.abort()
        }
      }
      await Promise.all(pending.map((turn) => turn.settled))
      bound.check()
      if (preference) {
        capability.check?.()
      }
      const snapshot = await bound.access({
        op: 'configure',
        revision: previous.revision,
        preference:
          input === 'auto'
            ? 'auto'
            : preference
              ? {
                  route: preference,
                  stamp: capability.stamp,
                  configuration: previous.configuration
                }
              : null
      })
      return present(bound, snapshot, await resolve(context))
    } finally {
      changing.delete(owner)
    }
  }

  async function cancel(context: WorldContext, requestId: string) {
    const { owner, caller } = bind(context)
    const turn = queue
      .entries(owner)
      .find(({ meta }) => meta.caller === caller && meta.requestId === requestId)
    requireThat(turn && !turn.meta.committing, 'stale')
    turn.meta.stop.abort()
    await turn.settled
    return cancelled(context, turn.meta)
  }

  async function cancelled(
    context: WorldContext,
    { requestId, runId }: Extraction
  ): Promise<WorldProcessingState> {
    return { ...(await state(context)), status: 'cancelled', requestId, runId }
  }

  async function run<T>(
    context: WorldContext,
    input: WorldProcessingRequest,
    deliver: (text: string, signal: AbortSignal) => T,
    beforeSend?: () => Promise<void>,
    commit?: (draft: T, state: WorldProcessingState) => Promise<void>
  ): Promise<WorldProcessingResult<T>> {
    const request = runRequest.parse(input)
    const { requestId, source, start, end } = request
    const selected = source.slice(start, end)
    const bound = bind(context)
    const { owner, caller } = bound
    const pending = queue.entries(owner)
    requireThat(
      !changing.has(owner) && !pending.some(({ meta }) => meta.requestId === requestId),
      'conflict'
    )
    const runId = randomUUID()
    const stop = new AbortController()
    const lifetime = AbortSignal.any([bound.signal, stop.signal])
    const approval: Extraction['approval'] = pending.find(
      ({ meta }) => meta.approval.revision === request.revision
    )?.meta.approval ?? { revision: request.revision }
    const turn: Extraction = { caller, requestId, runId, stop, approval, committing: false }
    try {
      return await queue.run(owner, lifetime, extract, turn)
    } catch (error) {
      bound.check()
      if (stop.signal.aborted) {
        return { state: await cancelled(context, turn) }
      }
      throw error
    }

    async function extract(): Promise<WorldProcessingResult<T>> {
      const snapshot = await bound.access()
      lifetime.throwIfAborted()
      const capability = await resolve(context)
      const { revision } = snapshot
      const { preference, stamp } = selection(snapshot, capability)
      const signal = AbortSignal.any([
        lifetime,
        AbortSignal.timeout(90000),
        ...(capability.signal ? [capability.signal] : [])
      ])
      function check() {
        bound.check()
        signal.throwIfAborted()
        capability.check?.()
      }
      const current = async () => {
        check()
        const latest = await bound.access({ op: 'read', runId })
        const now = await resolve(context)
        check()
        requireThat(
          latest.revision === revision &&
            latest.selected?.runId === runId &&
            selection(latest, now).stamp === stamp &&
            !now.reason &&
            hasChoice(now.choices, preference?.route ?? null),
          'stale'
        )
      }
      check()
      const latestRevision = processingRevision(snapshot, stamp)
      // Only a previously verified approval for the same settings can follow a receipt advance.
      const fingerprint = key(
        'processing.approval',
        snapshot.configuration,
        snapshot.generation,
        snapshot.automatic,
        preference,
        stamp
      )
      requireThat(
        request.revision === latestRevision || approval.fingerprint === fingerprint,
        'stale'
      )
      approval.fingerprint = fingerprint
      request.revision = latestRevision
      requireThat(
        preference &&
          preference.configuration === snapshot.configuration &&
          preference.stamp === stamp &&
          !capability.reason &&
          hasChoice(capability.choices, preference.route),
        'unavailable'
      )
      const digest = processingDigest(context.identity, request, preference.route, runId)
      await bound.access({
        op: 'reserve',
        requestId,
        runId,
        digest,
        revision,
        ...(snapshot.automatic ? { automatic: preference } : {})
      })
      let sent = false
      let received = false
      let draft: T | undefined
      let resultHash: string | undefined
      try {
        check()
        const text = await capability.execute({
          route: preference.route,
          signal,
          prompt: processingPrompt(runId, selected),
          async beforeSend() {
            requireThat(!sent, 'conflict')
            await beforeSend?.()
            await current()
            check()
            sent = true
          }
        })
        requireThat(sent, 'unverified')
        await current()
        check()
        received = true
        const triple = proposal(runId, text)
        if (triple && mentionsEndpoints(selected, triple)) {
          resultHash = key('processing.proposal', triple)
          draft = deliver(JSON.stringify(triple), signal)
          requireThat(!(draft instanceof Promise) && draft !== undefined, 'invalid')
          check()
        }
      } catch {
        bound.check()
        turn.committing = true
        const status = stop.signal.aborted ? 'cancelled' : sent && !received ? 'unknown' : 'failed'
        const final = await bound.access({ op: 'finish', revision, runId, status })
        const refreshed = await resolve(context)
        const state = present(bound, final, refreshed, true)
        if (!sent && !stop.signal.aborted && !refreshed.reason) {
          return { state: { ...state, status: 'unavailable', reason: 'host' } }
        }
        return { state }
      }
      turn.committing = true
      if (draft === undefined) {
        const done = await bound.access({ op: 'finish', revision, runId, status: 'no_evidence' })
        return { state: present(bound, done, capability, true) }
      }
      const completed = await bound.access({
        op: 'finish',
        revision,
        runId,
        status: 'completed',
        proposal: resultHash
      })
      await current()
      check()
      const state = present(bound, completed, capability, true)
      await commit?.(draft, state)
      return { state, draft }
    }
  }
  return { state, reviews, configure, cancel, run }
}
