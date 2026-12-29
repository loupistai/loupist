import type { StorageDetails } from './loupist/domain-error'
export type WorldProcessingIsolation = 'tool-free' | 'read-only-sandbox'

export type WorldProcessingEffortOption = {
  value: string
  label: string
  description?: string
  shortLabel?: string
}

export type WorldProcessingRoute = {
  agent?: string
  option?: string
  provider: string
  model: string
  label?: string
  isolation?: WorldProcessingIsolation
  effort?: string
  efforts?: WorldProcessingEffortOption[]
  defaultEffort?: string
}
export type WorldProcessingPreference = WorldProcessingRoute | null

export type WorldProcessingRequest = {
  requestId: string
  revision: string
  source: string
  start: number
  end: number
}

export type WorldProcessingJob = {
  runId: string
  preview?: string
  cancellable: boolean
}
export type WorldProcessingOutcome = {
  runId: string
  preview: string
  status: 'completed' | 'cancelled' | 'failed' | 'unknown' | 'unavailable' | 'stale'
  added: number
}
export type WorldProcessingQueue = {
  recent: WorldProcessingOutcome[]
  active: WorldProcessingJob | null
  queued: WorldProcessingJob[]
}

export type WorldStorageState =
  | 'missing-binary'
  | 'setup-required'
  | 'disabled'
  | 'unavailable'
  | 'empty'
  | 'ready'
export type WorldProcessingState = {
  needsBackgroundApproval?: boolean
  world?: WorldStorageState
  storage?: StorageDetails
  mode?: 'unset' | 'chat' | 'model'
  preference: WorldProcessingPreference
  choices: WorldProcessingRoute[]
  revision: string
  status:
    | 'disabled'
    | 'unavailable'
    | 'ready'
    | 'running'
    | 'cancelled'
    | 'failed'
    | 'unknown'
    | 'completed'
    | 'no_evidence'
  reason?: 'account' | 'model' | 'host'
  requestId?: string
  runId?: string
}

export type WorldProcessingResult<T> = { state: WorldProcessingState; draft?: T }
