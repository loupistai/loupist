import { expect, it } from 'vitest'
import { Store } from '../persistence/loading-store/store'
import { resolveConsent } from './consent'
import { isHealthSampled } from './event-sampling'
import {
  bindOpenPerformanceSummary,
  flushOpenPerformanceSummary,
  recordOpenPerformanceCount,
  resetOpenPerformanceSummary
} from './open-performance-summary'

it('discards pending counts when a sampled installation reopens under disabled sharing', () => {
  const installId = '00000000-0000-4000-8000-000000000005'
  const store = new Store({
    serializedState: JSON.stringify({ settings: { telemetry: { optedIn: true, installId } } })
  })
  expect(isHealthSampled(store.getSettings().telemetry?.installId)).toBe(true)
  const rows: unknown[] = []
  let eligible = true
  bindOpenPerformanceSummary(
    store,
    () => eligible,
    (_name, row) => {
      rows.push(row)
      return true
    }
  )
  try {
    const event = { kind: 'chat', band: 'lt_100ms' }
    expect(recordOpenPerformanceCount(event)).toBe(true)
    eligible = resolveConsent(store.getSettings()).effective === 'enabled'
    expect(flushOpenPerformanceSummary()).toBe(false)
    expect(recordOpenPerformanceCount(event)).toBe(false)
    eligible = true
    expect(flushOpenPerformanceSummary()).toBe(false)
    expect(rows).toEqual([])
  } finally {
    resetOpenPerformanceSummary()
  }
})
