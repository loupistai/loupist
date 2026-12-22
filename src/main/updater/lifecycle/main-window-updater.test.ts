import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { createDetachedNativeSettingsProjection } from '../../core-desktop/native-settings-projection'

const setupAutoUpdater = vi.fn()
const electronApp = Object.assign(new EventEmitter(), { getVersion: () => '1.0.0' })

vi.mock('electron', () => ({ app: electronApp }))
vi.mock('../../ipc/ui', () => ({ getTrustedUIRendererWindow: () => null }))
vi.mock('../../startup/diagnostics/startup-diagnostics', () => ({ logStartupMilestone: vi.fn() }))
vi.mock('../../orca-profiles/cloud-auth/active-team-capabilities', () => ({}))
vi.mock('../../orca-profiles/profile-storage-paths', () => ({}))
vi.mock('../updater-service', () => ({ setupAutoUpdater }))
vi.mock('./electron-updater-proxy-session', () => ({
  applyProxyToElectronUpdaterSession: async () => {}
}))
vi.mock('../releases/updater-emergency-policy', () => ({
  getEmergencyUpdateFloor: () => null,
  watchEmergencyUpdateFloor: () => () => {}
}))
vi.mock('../releases/updater-release-policy', () => ({ applyEmergencyUpdateFloor: () => null }))

describe('scheduleMainWindowAutoUpdaterSetup', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    setupAutoUpdater.mockClear()
    electronApp.removeAllListeners()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  async function scheduleForShownWindow(): Promise<EventEmitter> {
    const { scheduleMainWindowAutoUpdaterSetup } = await import('./main-window-updater')
    const window = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    scheduleMainWindowAutoUpdaterSetup(
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: scheduling reads only once() and isDestroyed()
      window as unknown as BrowserWindow,
      createDetachedNativeSettingsProjection(tmpdir())
    )
    window.emit('ready-to-show')
    return window
  }

  it.each(['shown', 'cancelled quit', 'final quit'])(
    'never schedules a paint, fallback or menu load after %s',
    async (state) => {
      const slot = await import('../updater-service-slot')
      const load = vi.spyOn(slot, 'loadUpdaterService')
      const window = await scheduleForShownWindow()
      expect(window.listenerCount('ready-to-show')).toBe(0)
      expect(electronApp.listenerCount('will-quit')).toBe(0)
      if (state !== 'shown') {
        electronApp.emit('before-quit', { defaultPrevented: state === 'cancelled quit' })
      }
      if (state === 'final quit') {
        electronApp.emit('will-quit', { defaultPrevented: false })
      }
      await vi.advanceTimersByTimeAsync(20_000)
      const { ensureAutoUpdaterConfigured } = await import('./main-window-updater')
      await ensureAutoUpdaterConfigured()
      expect(load).not.toHaveBeenCalled()
      expect(setupAutoUpdater).not.toHaveBeenCalled()
    }
  )

  it('keeps the headless setup idle through the deferred callback', async () => {
    const slot = await import('../updater-service-slot')
    const load = vi.spyOn(slot, 'loadUpdaterService')
    const { setupHeadlessServeAutoUpdater } = await import('./main-window-updater')
    setupHeadlessServeAutoUpdater(
      createDetachedNativeSettingsProjection(tmpdir()),
      { getAgentStatusSnapshotFn: null },
      {}
    )
    await vi.runAllTimersAsync()
    expect(load).not.toHaveBeenCalled()
    expect(setupAutoUpdater).not.toHaveBeenCalled()
  })
})
