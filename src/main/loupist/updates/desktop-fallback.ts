import { app, autoUpdater, clipboard, powerMonitor, shell } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LoupistUpdateState } from '../../../shared/loupist/updates'
import {
  formatRedactedUpdateDiagnostics,
  updateDetails
} from '../../../shared/loupist/update-details'
import type { ReleaseSession } from '../../updater/lifecycle/release-session'
import { flushLifecycleTrace } from '../../updater/lifecycle/update-trace'
import { hasUnsettledNativeAttempt } from '../../updater/mac-install/consent-staging'
import {
  prepareLoupistShipItStaging,
  releaseThisProcessShipItOwners
} from '../../updater/mac-install/shipit-leftover-recovery'
import { isQuittingForUpdate } from '../../updater/updater-service-slot'
import { reconcileUpdate } from './handoff'
import { macDmgUrl, releasePage, releasesHomePage, windowsInstallerUrl } from './release'
import { MICROSOFT_STORE_PRODUCT_ID } from './store'

export function createPowerResumeWatcher(session: ReleaseSession): () => void {
  let timer: NodeJS.Timeout | undefined
  const onResume = (): void => {
    if (timer) {
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      void session.reconcileIfUncertain().then(() => session.checkAutomatically())
    }, 3_000)
    timer.unref()
  }
  powerMonitor.on('resume', onResume)
  return () => {
    clearTimeout(timer)
    timer = undefined
    powerMonitor.off('resume', onResume)
  }
}

export type StartupChannelHint = 'store' | 'nsis' | 'mac' | 'unknown'

export function isStoreRuntime(): boolean {
  return process.platform === 'win32' && process.windowsStore === true
}

export async function detectStartupChannelHint(): Promise<StartupChannelHint> {
  if (isStoreRuntime()) {
    return 'store'
  }
  try {
    const raw: unknown = JSON.parse(
      await readFile(join(process.resourcesPath, 'loupist-distribution.json'), 'utf8')
    )
    if (raw && typeof raw === 'object' && 'channel' in raw) {
      if (raw.channel === 'store' && process.platform === 'win32') {
        return 'store'
      }
      if (raw.channel === 'nsis' && process.platform === 'win32') {
        return 'nsis'
      }
      if (raw.channel === 'mac' && process.platform === 'darwin') {
        return 'mac'
      }
    }
  } catch {
    // Unknown marker stays closed.
  }
  return 'unknown'
}

export function unavailableUpdateState(
  failure?: 'unexpected',
  channelHint: StartupChannelHint = 'unknown'
): LoupistUpdateState {
  if (channelHint === 'store' || isStoreRuntime()) {
    return {
      channel: 'store',
      status: failure ? 'error' : 'idle',
      currentVersion: app.getVersion(),
      canCheck: false,
      canInstall: false,
      storeProductId: MICROSOFT_STORE_PRODUCT_ID,
      ...(failure ? { failure } : {})
    }
  }
  return {
    channel: 'disabled',
    status: 'idle',
    currentVersion: app.getVersion(),
    ...(failure ? { failure } : {})
  }
}

export function canOpenExternalManualFallback(
  channelHint: StartupChannelHint,
  sessionChannel?: LoupistUpdateState['channel']
): boolean {
  if (isStoreRuntime() || channelHint === 'store' || sessionChannel === 'store') {
    return false
  }
  // On Windows, require affirmative NSIS identity before opening GitHub links.
  if (process.platform === 'win32') {
    return sessionChannel === 'nsis' || channelHint === 'nsis'
  }
  return true
}

export function openManualFallbackUrl(action: unknown, arg: unknown): Promise<void> {
  const version = typeof arg === 'string' ? arg : undefined
  const url =
    action === 'download-manual' && process.platform === 'darwin'
      ? macDmgUrl(version)
      : action === 'download-manual' && process.platform === 'win32'
        ? windowsInstallerUrl(version)
        : action === 'download-manual'
          ? releasesHomePage
          : releasePage(version)
  return shell.openExternal(url)
}

export async function copyRedactedUpdateDiagnostics(
  updates: ReleaseSession | undefined,
  startupFailure: 'unexpected' | undefined,
  channelHint: StartupChannelHint,
  canWrite: () => boolean
): Promise<LoupistUpdateState> {
  await flushLifecycleTrace()
  const events = await updateDetails(app.getPath('userData'))
  const fallback = unavailableUpdateState(startupFailure, channelHint)
  const summary = updates?.getDiagnosticSummary() ?? {
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    channel: fallback.channel,
    status: fallback.status,
    stage: 'startup' as const,
    reason: startupFailure
  }
  if (canWrite()) {
    clipboard.writeText(formatRedactedUpdateDiagnostics(summary, events))
  }
  return updates?.snapshot() ?? fallback
}

export function createMacReconciler(
  profile: string,
  current: string,
  shouldSweep: boolean
): () => Promise<'installed' | 'interrupted' | 'uncertain' | 'handoff' | undefined> {
  return async () => {
    if (hasUnsettledNativeAttempt(autoUpdater)) {
      return 'uncertain'
    }
    const next = await reconcileUpdate(profile, current)
    if (hasUnsettledNativeAttempt(autoUpdater)) {
      return 'uncertain'
    }
    if (next === 'interrupted' && shouldSweep) {
      void prepareLoupistShipItStaging({ registerOwner: false })
    }
    return next
  }
}

export function attachUpdateQuitCleanup(cleanupResume: () => void, stopSession?: () => void): void {
  app.once('will-quit', () => {
    cleanupResume()
    stopSession?.()
    if (process.platform === 'darwin' && !isQuittingForUpdate()) {
      void releaseThisProcessShipItOwners()
    }
  })
}
