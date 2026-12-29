import { LoupistDomainError, type StorageDetails } from '../../../shared/loupist/domain-error'
import { worldProcessor } from './desktop-processor'
import { worldSummary } from './world-summary'
import type { KnowledgeRequest } from '../../../shared/rpc-contract/loupist-params'
import { authorized, inspectWorld } from '../world/publisher'
import { checkCompletion, type Trace } from '../world/proposal'
import type {
  WorldStorageState,
  WorldProcessingRoute,
  WorldProcessingState
} from '../../../shared/world-processing'
import { requireThat } from '../contract'
import { stripRouteCatalog } from '../processing/contract'
import type { desktopReader } from '../workspace-access'

type Engine = Extract<KnowledgeRequest, { action: 'world' }>
export type Draft = {
  origin?: string
  desktop?: boolean
  id: string
  request: Engine
  head: string
  expires: number
  trace?: Trace
}

export async function pendingDrafts(drafts: Draft[], reader?: ReturnType<typeof desktopReader>) {
  const blocked = await blockedExtractions(reader, drafts)
  return drafts
    .filter((d) => d.expires > Date.now())
    .map(({ id, request: r, trace }) => {
      const reason = trace && (reader ? blocked.get(trace.runId) : ('unavailable' as const))
      if (reason) {
        return { id, view: r.action, blocked: reason, summary: '' }
      }
      if (r.verb === 'configure' || r.verb === 'extract') {
        return {
          id,
          view: r.action,
          operation: r.verb,
          processingMode: r.verb === 'configure' ? processingMode(r.agent, r.model) : undefined,
          summary:
            r.verb === 'extract'
              ? (r.input ?? '')
              : [r.agent, r.model, r.effort].filter(Boolean).join(' · ')
        }
      }
      return {
        id,
        view: r.action,
        fact: r.verb === 'propose' && r.input ? worldSummary(r.input, id) : undefined,
        summary: [r.action, r.verb, r.agent, r.model, r.ref, r.input].filter(Boolean).join(' ')
      }
    })
}

async function blockedExtractions(
  reader: ReturnType<typeof desktopReader> | undefined,
  drafts: { trace?: Trace }[]
) {
  const traces = drafts.flatMap(({ trace }) => (trace ? [trace] : []))
  const blocked = new Map<string, 'stale' | 'unavailable'>()
  if (!traces.length || !reader) {
    return blocked
  }
  try {
    await reader('world', async (context) => {
      const head = await inspectWorld(context)
      const states = await worldProcessor.reviews(
        context,
        traces.map((t) => t.runId)
      )
      for (const trace of traces) {
        const state = states.get(trace.runId)
        if (!state || state.status === 'unavailable') {
          blocked.set(trace.runId, 'unavailable')
          continue
        }
        try {
          requireThat(trace.head === head, 'stale')
          checkCompletion(state, trace)
        } catch {
          blocked.set(trace.runId, 'stale')
        }
      }
    })
  } catch {
    for (const trace of traces) {
      blocked.set(trace.runId, 'unavailable')
    }
  }
  return blocked
}

function processingMode(agent?: string, model?: string): 'unset' | 'chat' | 'model' {
  if (!model || model === agent) {
    if (agent === 'unset' || agent === 'auto') {
      return 'unset'
    }
    if (agent === 'chat' || agent === 'off') {
      return 'chat'
    }
  }
  return 'model'
}

export function resolveProcessingChoice(
  choices: readonly WorldProcessingRoute[],
  agent: string | undefined,
  model: string | undefined,
  effort?: string
): WorldProcessingRoute | null | 'unset' {
  const mode = processingMode(agent, model)
  if (mode !== 'model') {
    requireThat(effort === undefined, 'invalid_request')
    return mode === 'unset' ? 'unset' : null
  }
  requireThat(agent && model, 'invalid_request')
  const matching = choices.filter((row) => row.agent === agent)
  const exact = matching.filter((row) => row.option === model)
  const options = exact.length ? exact : matching.filter((row) => row.model === model)
  requireThat(options.length === 1, 'unknown_model')
  const choice = options[0]
  if (effort !== undefined) {
    requireThat(
      choice.efforts?.some((option) => option.value === effort),
      'unknown_effort'
    )
    return { ...stripRouteCatalog(choice), effort }
  }
  return stripRouteCatalog(choice)
}

export async function worldStorageState(
  reader: ReturnType<typeof desktopReader>,
  chat = false
): Promise<{ world: WorldStorageState; storage?: StorageDetails }> {
  try {
    return await reader('world', async (context) => {
      const { hasContent } = await authorized(
        context,
        {
          scope: context.scope,
          purpose: 'editor',
          includeRevisions: false,
          manifestOnly: { chat }
        },
        context.signal
      )
      return { world: hasContent ? ('ready' as const) : ('empty' as const) }
    })
  } catch (error) {
    const storage = error instanceof LoupistDomainError ? error.details : undefined
    if (
      error instanceof Error &&
      (error.message === 'setup-required' ||
        error.message === 'missing-binary' ||
        error.message === 'disabled')
    ) {
      return { world: error.message, ...(storage && { storage }) }
    }
    return { world: 'unavailable', ...(storage && { storage }) }
  }
}

export async function readDesktopModelsOrStatus(
  reader: ReturnType<typeof desktopReader>,
  chat = false,
  refresh = false
): Promise<WorldProcessingState> {
  const { world, storage } = await worldStorageState(reader, chat)
  if (world !== 'ready' && world !== 'empty') {
    return {
      world,
      status: 'unavailable',
      revision: '',
      choices: [],
      preference: null,
      ...(storage && { storage })
    }
  }
  return reader('world', async (context) => {
    context.check()
    return {
      ...(await worldProcessor.state(context, undefined, refresh ? 'refresh' : 'saved')),
      world
    }
  })
}

export function describeProcessing(state: WorldProcessingState, operation: 'models' | 'status') {
  const { world, revision, preference, mode, status, choices } = state
  const processing = mode ?? 'unknown'
  return {
    world,
    processing,
    status,
    revision,
    preference,
    reason: state.reason,
    ...(state.storage && { storage: state.storage }),
    ...(state.needsBackgroundApproval && { needsBackgroundApproval: true }),
    ...(operation === 'models' && { choices })
  }
}
