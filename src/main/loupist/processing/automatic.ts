import { key } from '../contract'
import type { ProcessingSnapshot } from './settings'
import type {
  WorldProcessingPreference,
  WorldProcessingRoute,
  WorldProcessingState
} from '../../../shared/world-processing'
import { routeMatchesChoice, stripRouteCatalog, processingRevision } from './contract'

const lightweight = /(?:^|[./:_-])(?:mini|nano|flash|haiku|lite|small|spark)(?:$|[./:_-])/i
const otherTask =
  /(?:^|[./:_-])(?:audio|image|realtime|vision|embedding|tts|transcribe|search|research|moderation)(?:$|[./:_-])/i

// Preserve catalog order within an isolation tier. Never upgrade to a large default model.
export function automaticRoute(verified: readonly WorldProcessingRoute[]) {
  const eligible = verified.filter(({ model }) => lightweight.test(model) && !otherTask.test(model))
  const choice = eligible.find((row) => row.isolation === 'tool-free') ?? eligible[0]
  if (!choice) {
    return undefined
  }
  const effort = ['minimal', 'low'].find((level) =>
    choice.efforts?.some((option) => option.value === level)
  )
  return { ...stripRouteCatalog(choice), ...(effort ? { effort } : {}) }
}

export const hasChoice = (
  choices: readonly WorldProcessingRoute[],
  target: WorldProcessingPreference
) => choices.some((choice) => routeMatchesChoice(target, choice))

export type Execution = {
  route: WorldProcessingRoute
  prompt: string
  signal: AbortSignal
  beforeSend(): Promise<void>
}
export type Capability = {
  recommended?: WorldProcessingRoute
  choices: WorldProcessingRoute[]
  stamp: string
  reason?: WorldProcessingState['reason']
  signal?: AbortSignal
  check?(): void
  execute(input: Execution): Promise<string>
}

export function selection(snapshot: ProcessingSnapshot, capability: Capability) {
  const { recommended, choices } = capability
  if (!snapshot.automatic) {
    return { preference: snapshot.preference, stamp: capability.stamp, choices }
  }
  // Bind the approval and receipt to the exact recommendation, even if only verification changes.
  const stamp = key('processing.auto', capability.stamp, recommended ?? null)
  const current = recommended && {
    route: recommended,
    stamp,
    configuration: snapshot.configuration
  }
  return { preference: snapshot.preference ?? current, stamp, choices }
}

export function processingState(
  snapshot: ProcessingSnapshot,
  capability: Capability,
  reviewing: boolean,
  running?: { requestId: string; runId: string }
): WorldProcessingState {
  const { preference, stamp, choices } = selection(snapshot, capability)
  const receipt = reviewing ? snapshot.selected : snapshot.last
  const state = {
    automatic: snapshot.automatic,
    preference: preference?.route ?? null,
    choices,
    revision: processingRevision(snapshot, stamp)
  }
  if (!reviewing && running) {
    return { ...state, status: 'running', requestId: running.requestId, runId: running.runId }
  }
  if (!preference) {
    return snapshot.automatic
      ? { ...state, status: 'unavailable', reason: capability.reason ?? 'model' }
      : { ...state, status: 'disabled', reason: capability.reason }
  }
  const reason =
    capability.reason ??
    (preference.configuration !== snapshot.configuration
      ? 'host'
      : !hasChoice(choices, preference.route)
        ? 'model'
        : preference.stamp !== stamp
          ? 'account'
          : undefined)
  if (reason) {
    return { ...state, status: 'unavailable', reason }
  }
  if (receipt) {
    return {
      ...state,
      status: receipt.status,
      runId: receipt.runId,
      requestId: receipt.requestId
    }
  }
  return { ...state, status: 'ready' }
}
