// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import type { RemoteServerUpdateSupport } from '../../../../../../shared/remote-runtime/host-catalog/remote-server-update'
import type { RemoteServerUpdateEntry } from '../../../../../../shared/remote-runtime/host-updates/remote-server-update-entry'
import { getRemoteServerBatchState } from './RemoteServerUpdateDialog'
import { isOldOrcadManualUpdate } from './RemoteServerUpdateStatus'

const server: RemoteServerUpdateEntry = {
  environmentId: 'env-1',
  name: 'build-box',
  phase: 'available',
  currentVersion: '1.4.270',
  targetVersion: '1.4.281',
  progress: null,
  runtimeId: null,
  liveTabCount: 1,
  liveLeafCount: 1,
  support: null,
  error: null
}

// A row held for terminals leaves Update all's count; Update all and the restart warning stay
// while another row can still be batch updated, and hide once none can.
it('keeps Update all and the restart warning while a held row sits beside an updatable one', () => {
  const held: RemoteServerUpdateEntry = {
    ...server,
    updateAnyway: { incumbentVersion: '1.4.270' }
  }
  const other: RemoteServerUpdateEntry = {
    ...server,
    environmentId: 'env-2',
    name: 'ci-runner',
    liveTabCount: 0,
    liveLeafCount: 0
  }
  const mixed = getRemoteServerBatchState([held, other])
  expect(mixed.eligible.map((entry) => entry.environmentId)).toEqual(['env-2'])
  expect(mixed.showUpdateAll).toBe(true)
  expect(mixed.showRestartWarning).toBe(true)
  expect([mixed.liveTabCount, mixed.liveLeafCount]).toEqual([1, 1])

  const onlyHeld = getRemoteServerBatchState([held, { ...other, phase: 'updated' }])
  expect(onlyHeld.eligible).toEqual([])
  expect(onlyHeld.showUpdateAll).toBe(false)
  expect(onlyHeld.showRestartWarning).toBe(false)
})

it('distinguishes legacy Linux servers from hosts restricted to manual updates', () => {
  const support: RemoteServerUpdateSupport = {
    installMode: 'unsupported-headless-serve',
    automatic: false,
    reason: 'updater-unavailable'
  }
  const legacy: RemoteServerUpdateEntry = {
    ...server,
    phase: 'manual',
    isLinuxOrcad: true,
    support
  }

  expect(isOldOrcadManualUpdate(legacy)).toBe(true)
  expect(isOldOrcadManualUpdate({ ...legacy, isLinuxOrcad: false })).toBe(false)
  expect(isOldOrcadManualUpdate({ ...legacy, support: { ...support, manualOnly: true } })).toBe(
    false
  )
  expect(
    isOldOrcadManualUpdate({
      ...legacy,
      support: { ...support, reason: 'manual-service-update-required' }
    })
  ).toBe(false)
  expect(isOldOrcadManualUpdate({ ...legacy, support: null })).toBe(false)
})
