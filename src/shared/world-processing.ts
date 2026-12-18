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
export type WorldProcessingQueue = {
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
  world?: WorldStorageState
  automatic?: boolean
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
