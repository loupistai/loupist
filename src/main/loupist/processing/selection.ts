import type { ProcessingSnapshot } from './settings'
import type {
  WorldProcessingPreference,
  WorldProcessingRoute,
  WorldProcessingState
} from '../../../shared/world-processing'
import { routeMatchesChoice, processingRevision } from './contract'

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
  stampFor?(route: WorldProcessingRoute): string | undefined
  choices: WorldProcessingRoute[]
  stamp: string
  reason?: WorldProcessingState['reason']
  signal?: AbortSignal
  check?(): void
  execute(input: Execution): Promise<string>
}

export function selection(snapshot: ProcessingSnapshot, capability: Capability) {
  const { preference } = snapshot
  const { choices, stamp } = capability
  if (!preference || preference.stamp === stamp) {
    return { preference, stamp, choices }
  }
  return { preference, stamp: capability.stampFor?.(preference.route) ?? stamp, choices }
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
    mode: snapshot.mode,
    ...(preference && !snapshot.backgroundGrant && { needsBackgroundApproval: true }),
    preference: preference?.route ?? null,
    choices,
    revision: processingRevision(snapshot, stamp)
  }
  if (!reviewing && running) {
    return { ...state, status: 'running', requestId: running.requestId, runId: running.runId }
  }
  if (!preference) {
    return { ...state, status: 'ready' }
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
