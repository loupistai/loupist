import { createCurator } from './curator'
import { runExtraction, type CatalogRead, type Resolve, type ExtractionPlan } from './run'
import { articleWindows } from './article-windows'
import { type Article, articlePrompt, articleFacts } from './article'
import { edgeKey } from '../world/history'
import { inspectWorld } from '../world/publisher'
import type { WorldFact } from '../../../shared/world-editor'
import { randomUUID } from 'node:crypto'
import type {
  WorldProcessingPreference,
  WorldProcessingRequest,
  WorldProcessingResult,
  WorldProcessingState
} from '../../../shared/world-processing'
import { key, requireThat } from '../contract'
import type { WorldContext } from '../desktop-knowledge-graph'
import { createExtractionQueue, type Extraction, type Background } from './extraction-queue'
import { binding } from './binding'
import {
  processingPrompt,
  processingDigest,
  processingRevision,
  proposal,
  route,
  runRequest,
  stripRouteCatalog
} from './contract'
import type { ProcessingSnapshot } from './settings'

import { hasChoice, processingState, selection, type Capability } from './selection'
export type { Capability, Execution } from './selection'

type Bound = ReturnType<typeof binding>
export function createWorldProcessor(
  resolve: Resolve,
  configurationLifetime: (owner: string) => AbortSignal
) {
  const bind = (ctx: WorldContext) => binding(ctx, configurationLifetime(ctx.scope.owner))
  const changing = new Set<string>()
  const queue = createExtractionQueue(bind)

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

  async function state(
    context: WorldContext,
    runId?: string,
    mode: CatalogRead = runId === undefined ? 'saved' : 'selected'
  ) {
    const bound = bind(context)
    const snapshot = await bound.access({ op: 'read', runId })
    return present(bound, snapshot, await resolve(context, snapshot, mode), runId !== undefined)
  }

  async function reviews(context: WorldContext, runs: string[]) {
    const bound = bind(context)
    const capability = await resolve(context, await bound.access(), 'selected')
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
    input: WorldProcessingPreference | 'unset',
    expected: string
  ) {
    const parsed = input === 'unset' ? null : route.nullable().parse(input)
    const preference = parsed ? stripRouteCatalog(parsed) : null
    const bound = bind(context)
    const { owner } = bound
    requireThat(!changing.has(owner), 'conflict')
    changing.add(owner)
    try {
      const previous = await bound.access()
      const capability = await resolve(context, previous, 'saved')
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
        mode: input === 'unset' ? 'unset' : preference ? 'model' : 'chat',
        preference: preference
          ? {
              route: preference,
              stamp: capability.stampFor?.(preference) ?? capability.stamp,
              configuration: previous.configuration
            }
          : null
      })
      return present(bound, snapshot, await resolve(context, snapshot, 'saved'))
    } finally {
      changing.delete(owner)
    }
  }

  async function cancel(context: WorldContext, requestId: string) {
    const job = await queue.cancel(context, requestId)
    return cancelled(context, job)
  }

  async function cancelled(
    context: WorldContext,
    { requestId, runId }: Extraction
  ): Promise<WorldProcessingState> {
    return {
      ...(await state(context, undefined, 'selected')),
      status: 'cancelled',
      requestId,
      runId
    }
  }

  async function run<T>(
    context: WorldContext,
    input: WorldProcessingRequest,
    deliver: (text: string, signal: AbortSignal) => T,
    beforeSend?: () => Promise<void>,
    commit?: (draft: T, state: WorldProcessingState) => Promise<void>
  ): Promise<WorldProcessingResult<T>> {
    const request = runRequest.parse(input)
    const selected = request.source.slice(request.start, request.end)
    return schedule(context, request, {
      preview: selected,
      prompt: (runId) => processingPrompt(runId, selected),
      parse(runId, text, signal) {
        const triple = proposal(runId, text, selected)
        if (!triple) {
          return
        }
        const draft = deliver(JSON.stringify(triple), signal)
        requireThat(!(draft instanceof Promise) && draft !== undefined, 'invalid')
        return { draft, resultHash: key('processing.proposal', triple) }
      },
      beforeSend,
      commit
    })
  }

  async function processArticle(
    context: WorldContext,
    article: Article,
    requestId: string,
    background: Background,
    commit: (facts: WorldFact[], check: () => void) => Promise<void>
  ) {
    const bound = bind(context)
    const snapshot = await bound.access().catch(async (error) => {
      if (!(error instanceof Error) || error.message !== 'setup-required') {
        throw error
      }
      await inspectWorld(context)
      return bound.access()
    })
    requireThat(snapshot.preference, snapshot.mode)
    requireThat(snapshot.backgroundGrant, 'unavailable')
    const { source, metadata } = article
    const windows = articleWindows(article)
    const facts: WorldFact[] = []
    const seen = new Set<string>()
    return schedule<WorldFact[]>(
      context,
      { requestId, source, start: 0, end: source.length, revision: snapshot.revision },
      {
        background,
        preview: metadata.title,
        admissionRoute: snapshot.preference.route,
        windows: windows.length,
        prompt: (_runId, index) => articlePrompt(windows[index]),
        parse(_runId, text, _signal, index) {
          for (const fact of articleFacts(text, windows[index])) {
            const edge = edgeKey(fact)
            if (!seen.has(edge)) {
              seen.add(edge)
              facts.push(fact)
            }
          }
          requireThat(facts.length <= 512, 'too_many_facts')
          if (index + 1 < windows.length) {
            return
          }
          if (!facts.length) {
            return
          }
          return { draft: facts, resultHash: key('processing.article', facts) }
        },
        commit: (facts, _state, check) => commit(facts, check)
      }
    )
  }

  async function schedule<T>(
    context: WorldContext,
    request: WorldProcessingRequest,
    plan: ExtractionPlan<T>
  ): Promise<WorldProcessingResult<T>> {
    const { requestId } = request
    const { background } = plan
    const bound = bind(context)
    const { owner } = bound
    const pending = queue.entries(owner)
    requireThat(
      !changing.has(owner) && !pending.some(({ meta }) => meta.requestId === requestId),
      'conflict'
    )
    const runId = randomUUID()
    const stop = new AbortController()
    const lifetime = AbortSignal.any([bound.signal, stop.signal])
    const turn = {
      requestId,
      runId,
      stop,
      lifetime,
      background,
      bytes: Buffer.byteLength(request.source)
    }
    const { revision } = request
    const route = plan.admissionRoute
    let reserved = false
    const admission =
      background && route
        ? {
            async prepare() {
              lifetime.throwIfAborted()
              const digest = processingDigest(context.identity, request, route, runId)
              await bound.access({ op: 'reserve', requestId, runId, digest, revision })
              reserved = true
              background.accepted(runId)
            },
            async failed() {
              if (!reserved || bound.signal.aborted) {
                return
              }
              const { selected } = await bound.access({ op: 'read', runId })
              if (selected && !selected.closed) {
                await bound.access({
                  op: 'finish',
                  revision,
                  runId,
                  status: stop.signal.aborted ? 'cancelled' : 'unknown'
                })
              }
            }
          }
        : undefined
    try {
      return await queue.run(
        bound,
        plan.preview,
        turn,
        (beginCommit) => runExtraction(context, bound, resolve, request, plan, turn, beginCommit),
        admission
      )
    } catch (error) {
      bound.check()
      if (stop.signal.aborted && !background) {
        return { state: await cancelled(context, turn) }
      }
      throw error
    }
  }

  return {
    state,
    reviews,
    configure,
    cancel,
    run,
    processArticle,
    curate: createCurator(bind, schedule),
    activity: queue.activity,
    onQueueChanged: queue.onQueueChanged,
    clearHistory: queue.clearHistory,
    cancelChat: queue.cancelChat
  }
}
