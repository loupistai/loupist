import type { Timeframe } from './rpc-contract/chart-params'

export type ChartSignalLink = {
  studyId: string
  versionHash: string
  key: string
  automationId: string
  tf: Timeframe
  through: number
  active: boolean
  generation?: number
  missed?: number
  lastMissed?: number
  restoredThrough?: number
  unresolvedThrough?: number
  lastWake?: ChartWake
  earlierWakes?: ChartWake[]
  blocked?: boolean
}

type ChartWake = {
  signalId: string
  at: number
  outcome?: 'recorded' | 'unavailable' | 'busy' | 'limited' | 'background' | 'unconfirmed'
}
