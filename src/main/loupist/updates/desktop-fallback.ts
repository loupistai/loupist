import { app, clipboard, shell } from 'electron'
import type { LoupistUpdateState } from '../../../shared/loupist/updates'
import {
  formatRedactedUpdateDiagnostics,
  updateDetails
} from '../../../shared/loupist/update-details'
import type { ReleaseSession } from '../../updater/lifecycle/release-session'
import { flushLifecycleTrace } from '../../updater/lifecycle/update-trace'
import { macDmgUrl, releasePage, releasesHomePage, windowsInstallerUrl } from './release'

export function isStoreRuntime(): boolean {
  return process.platform === 'win32' && process.windowsStore === true
}

export function unavailableUpdateState(failure?: 'unexpected'): LoupistUpdateState {
  return {
    channel: 'disabled',
    status: 'idle',
    currentVersion: app.getVersion(),
    ...(failure ? { failure } : {})
  }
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
  canWrite: () => boolean
): Promise<LoupistUpdateState> {
  await flushLifecycleTrace()
  const events = await updateDetails(app.getPath('userData'))
  const summary = updates?.getDiagnosticSummary() ?? {
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    channel: 'disabled' as const,
    status: 'idle' as const,
    stage: 'startup' as const,
    reason: startupFailure
  }
  if (canWrite()) {
    clipboard.writeText(formatRedactedUpdateDiagnostics(summary, events))
  }
  return updates?.snapshot() ?? unavailableUpdateState(startupFailure)
}
