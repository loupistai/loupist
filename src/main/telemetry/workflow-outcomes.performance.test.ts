// Perf contract for PR #81170: a saved opt-in must not trigger any open-tab scans.
import { expect, it, vi } from 'vitest'
import { getDefaultSettings } from '../../shared/orca-profiles/constants'

const SAMPLED = '00a1b2c3-4444-4555-8666-777788889999'
const UNSAMPLED = 'ff112233-4444-4555-8666-777788889999'
const R = '../../renderer/src'
type U = unknown
type Fn = (...a: U[]) => U
const ext = await vi.importActual<Record<string, Fn>>(
  `${R}/components/editor/loading/editor-external-read-telemetry`
)
const mkSettings = (installId: string) => ({
  ...getDefaultSettings('/home'),
  telemetry: { optedIn: true, installId, existedBeforeTelemetryRelease: false }
})

it.each([10, 100])('avoids scanning %i open tabs even with a migrated opt-in', (tabs) => {
  let visited = 0
  const openFiles = Array.from({ length: tabs }, (_, i) => ({
    get id() {
      return (visited++, `f${i}`)
    },
    isDirty: false
  }))
  const target = `f${tabs - 1}`
  const opts = { externalEventGeneration: 1 }
  for (const installId of [UNSAMPLED, SAMPLED]) {
    const state = { openFiles, settings: mkSettings(installId) }
    ext.observeExternalReadError('content', opts, state, target, new Error('ENOENT'))
    ext.observeExternalReadSuccess('content', opts, state, target, {
      content: 'fresh',
      isBinary: false
    })
    ext.observeExternalReadError('diff', opts, state, target, new Error('file_too_large'))
    expect(visited).toBe(0)
  }
})
