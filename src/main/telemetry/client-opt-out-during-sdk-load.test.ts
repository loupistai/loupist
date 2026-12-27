import { expect, it } from 'vitest'
import { Store } from '../persistence/loading-store/store'
import {
  _setStoreForTests,
  initTelemetry,
  isTelemetryEnabled,
  persistBannerAcknowledgeWithoutEmitting,
  setOptIn,
  shutdownTelemetry,
  track
} from './client'
import { isStartDeferred, hasSendableHeldCaptures } from './posthog-client-start'
import { isPostHogSdkLoaded } from './posthog-transport'

it.each([false, true])(
  'keeps telemetry offline with a stored opt-in of %s through restart',
  async (optedIn) => {
    const telemetry = {
      optedIn,
      installId: '00000000-0000-4000-8000-000000000005',
      sharingWasOff: true
    }
    try {
      for (let boot = 0; boot < 2; boot++) {
        const store = new Store({ serializedState: JSON.stringify({ settings: { telemetry } }) })
        initTelemetry(store, (start) => start())
        try {
          await Promise.all([setOptIn('settings', true), persistBannerAcknowledgeWithoutEmitting()])
          expect(store.getSettings().telemetry?.optedIn).toBe(optedIn)
          expect(isTelemetryEnabled()).toBe(false)
          expect(track('app_opened', {})).toBe(false)
          expect(track('telemetry_opted_in', { via: 'settings' })).toBe(false)
          expect(isStartDeferred()).toBe(false)
          expect(hasSendableHeldCaptures()).toBe(false)
        } finally {
          await shutdownTelemetry()
        }
        expect(isPostHogSdkLoaded()).toBe(false)
      }
    } finally {
      _setStoreForTests(null)
    }
  }
)
