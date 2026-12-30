import { app, ipcMain, type IpcMainInvokeEvent } from 'electron'
import type { LoupistUpdateState } from '../../../shared/loupist/updates'
import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import type { AgentStatusIpcPayload } from '../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { isFullTrustUIRendererMainFrame } from '../../ipc/ui'
import { mainWindow } from '../../window/app-window-registry'
import { sendToMainWindow } from '../../window/app-window-routing'
import { ReleaseSession, type ArmedInstallResult } from '../../updater/lifecycle/release-session'
import type { ReleaseSessionOptions } from '../../updater/lifecycle/release-source'
import { traceLifecycle } from '../../updater/lifecycle/update-trace'
import { prepareLoupistShipItStaging } from '../../updater/mac-install/shipit-leftover-recovery'
import { quitProcess } from '../../startup/quit/process-quit-request'
import { restartApp } from '../../startup/quit/app-relaunch'
import { mainProcessState } from '../../startup/main-process-state'
import { sealWrites } from '../write-barrier'
import { programMode } from '../program-mode'
import {
  attachUpdateQuitCleanup,
  canOpenExternalManualFallback,
  copyRedactedUpdateDiagnostics,
  createPowerResumeWatcher,
  detectStartupChannelHint,
  isStoreRuntime,
  openManualFallbackUrl,
  unavailableUpdateState,
  type StartupChannelHint
} from './desktop-fallback'
import { reconcileUpdate, updateHandoff } from './handoff'
import { desktopUpdatePolicy } from './policy'
import { updatePreferences } from './preferences'
import { rehearsalEnabled } from './rehearsal-policy'
import { LoupistReleaseFeedAdapter } from './release-source'
import { MICROSOFT_STORE_PRODUCT_ID, microsoftStore } from './store'

type Hooks = {
  serve: boolean
  agents: () => readonly AgentStatusIpcPayload[]
  preserveState: () => Promise<void>
}

let service: Promise<ReleaseSession | undefined> | undefined
let activeSession: ReleaseSession | undefined
let lastHooks: Hooks | undefined
let startupFailure: 'unexpected' | undefined
let startupChannelHint: StartupChannelHint = 'unknown'
let resumeCleanup: (() => void) | undefined
let armedInstallRunning = false
let skipArmedInstallOnce = false

function wirePowerResume(session: ReleaseSession): void {
  resumeCleanup?.()
  resumeCleanup = createPowerResumeWatcher(session)
}

async function connect(hooks: Hooks): Promise<ReleaseSession | undefined> {
  if (!product.updateEngineEnabled || product.orcaReleaseServicesEnabled) {
    return undefined
  }
  startupChannelHint = await detectStartupChannelHint()
  const qa = await rehearsalEnabled()
  const policy = qa
    ? { channel: 'mac' as const, canInstall: true, refusal: undefined }
    : await desktopUpdatePolicy(app, hooks.serve)
  if (policy.channel === 'store' || policy.channel === 'nsis' || policy.channel === 'mac') {
    startupChannelHint = policy.channel
  }
  if (policy.refusal) {
    traceLifecycle(policy.refusal)
  }
  const profile = app.getPath('userData')
  const current = app.getVersion()
  const publish = (state: LoupistUpdateState) => sendToMainWindow('loupist-updates:changed', state)
  const shouldReconcileMac =
    process.platform === 'darwin' &&
    (qa || policy.channel === 'mac' || policy.refusal === 'signature')
  const shouldSweepMac =
    process.platform === 'darwin' && !qa && policy.channel === 'mac' && policy.canInstall
  const recovery = shouldReconcileMac ? await reconcileUpdate(profile, current) : undefined
  if (recovery) {
    traceLifecycle(recovery)
  }
  // Sweep only after reconciling, only for a verified production install, and never while uncertain.
  if (shouldSweepMac && recovery !== 'uncertain') {
    void prepareLoupistShipItStaging({ registerOwner: false })
  }
  const reconcile = shouldReconcileMac
    ? async () => {
        const next = await reconcileUpdate(profile, current)
        if (next === 'interrupted' && shouldSweepMac) {
          void prepareLoupistShipItStaging({ registerOwner: false })
        }
        return next
      }
    : undefined
  const preferences =
    policy.channel === 'disabled'
      ? undefined
      : await updatePreferences(profile).catch(() => undefined)
  if (policy.channel === 'store' || policy.channel === 'disabled') {
    const session = new ReleaseSession({
      channel: policy.channel,
      current,
      initialStatus: recovery === 'uncertain' ? 'uncertain' : 'idle',
      canInstall: false,
      storeProductId: policy.channel === 'store' ? MICROSOFT_STORE_PRODUCT_ID : undefined,
      preferences,
      publish,
      reconcile,
      failure: policy.refusal ?? (recovery === 'installed' ? undefined : recovery),
      trace: traceLifecycle,
      source: null,
      store:
        policy.channel === 'store'
          ? {
              open: microsoftStore.open,
              ...(process.windowsStore ? { check: microsoftStore.check } : {})
            }
          : undefined
    })
    activeSession = session
    if (policy.channel === 'store' && process.windowsStore) {
      wirePowerResume(session)
    }
    attachUpdateQuitCleanup(
      () => resumeCleanup?.(),
      () => session.stop()
    )
    return session
  }
  const source = qa
    ? (await import('./rehearsal')).rehearsalSource()
    : new LoupistReleaseFeedAdapter(policy.channel === 'mac', profile, policy.canInstall)
  const { sourceUpdater } = await import('../../updater/updater-service')
  const options: ReleaseSessionOptions = {
    channel: policy.channel,
    current,
    initialStatus: recovery === 'uncertain' ? 'uncertain' : 'idle',
    canInstall: policy.canInstall,
    source,
    reconcile,
    trace: traceLifecycle,
    failure: policy.refusal ?? (recovery === 'installed' ? undefined : recovery),
    preferences,
    publish
  }
  const session = sourceUpdater.useReleaseSource(options, {
    ...hooks,
    settled: programMode.settled,
    sealWrites,
    verifyHost: () => source.verifyHost(),
    verifyHostFast: () => (source.verifyHostFast ? source.verifyHostFast() : source.verifyHost()),
    handoff: (version, digest) => updateHandoff(profile, current, version, digest)
  })
  activeSession = session
  wirePowerResume(session)
  attachUpdateQuitCleanup(() => resumeCleanup?.())
  if (
    policy.channel === 'mac' &&
    policy.canInstall &&
    recovery !== 'uncertain' &&
    source.loadCachedMacUpdate
  ) {
    const initialRevision = session.getRevision()
    void source.loadCachedMacUpdate(current).then((cached) => {
      if (!cached) {
        return
      }
      if (activeSession !== session || session.snapshot().status === 'restarting') {
        cached.downloaded.dispose?.()
        return
      }
      session.hydrateCachedDownload(cached.release, cached.downloaded, initialRevision)
    })
  }
  return session
}

function startConnect(hooks: Hooks): Promise<ReleaseSession | undefined> {
  startupFailure = undefined
  return connect(hooks).catch(() => {
    traceLifecycle('unexpected')
    startupFailure = 'unexpected'
    activeSession = undefined
    service = undefined
    sendToMainWindow(
      'loupist-updates:changed',
      unavailableUpdateState('unexpected', startupChannelHint)
    )
    return undefined
  })
}

export function attachLoupistUpdates(hooks: Hooks): void {
  lastHooks = hooks
  service ??= startConnect(hooks)
}

export async function checkForLoupistUpdatesFromMenu(): Promise<void> {
  if (!service && lastHooks) {
    service = startConnect(lastHooks)
  }
  const updates = await service
  if (!updates) {
    return
  }
  const next = await updates.command('check')
  sendToMainWindow('loupist-updates:changed', next)
}

export function isArmedInstallInProgress(): boolean {
  return armedInstallRunning
}

export function tryStartArmedInstallOnQuit(options?: { stopBackground?: boolean }): boolean {
  if (skipArmedInstallOnce || armedInstallRunning || !activeSession?.hasArmedInstallOnQuit()) {
    return false
  }
  const session = activeSession
  armedInstallRunning = true
  void (async () => {
    let result: ArmedInstallResult = 'fallback-quit'
    try {
      result = await session.runArmedInstallOnQuit()
    } catch {
      result = 'fallback-quit'
    } finally {
      // Clear before issuing fallback quitProcess so before-quit does not veto the re-entrant quit.
      armedInstallRunning = false
    }
    if (result === 'fallback-quit') {
      if (options?.stopBackground) {
        mainProcessState.stopBackgroundOnQuit = true
      }
      skipArmedInstallOnce = true
      try {
        quitProcess()
      } finally {
        skipArmedInstallOnce = false
      }
    } else if (typeof result === 'object' && result.kind === 'hard-blocked') {
      mainWindow()?.webContents.send('loupist-updates:refused', result.code)
    }
  })()
  return true
}

function trusted(event: IpcMainInvokeEvent): boolean {
  return isFullTrustUIRendererMainFrame(event) && event.sender === mainWindow()?.webContents
}

export function registerLoupistUpdateHandlers(): void {
  ipcMain.handle('loupist-updates:state', async (event, ...args: unknown[]) => {
    if (!trusted(event) || args.length !== 0) {
      return unavailableUpdateState(undefined, startupChannelHint)
    }
    const updates = await service
    return updates?.snapshot() ?? unavailableUpdateState(startupFailure, startupChannelHint)
  })
  ipcMain.handle('loupist-updates:command', async (event, ...args: unknown[]) => {
    if (!trusted(event)) {
      return unavailableUpdateState(undefined, startupChannelHint)
    }
    const [action, arg] = args
    if (args.length === 1 && action === 'copy') {
      return copyRedactedUpdateDiagnostics(await service, startupFailure, startupChannelHint, () =>
        trusted(event)
      )
    }
    if (action === 'check' && !service && lastHooks) {
      service = startConnect(lastHooks)
    }
    const updates = await service
    if (!trusted(event)) {
      return unavailableUpdateState(undefined, startupChannelHint)
    }
    if (action === 'open-store' && !updates && isStoreRuntime()) {
      await microsoftStore.open().catch(() => undefined)
      return unavailableUpdateState(startupFailure, 'store')
    }
    if (action === 'relaunch' && args.length <= 2) {
      if (updates?.snapshot().failure === 'replaced') {
        await restartApp('installed-bundle-replaced')
      }
      return updates?.snapshot() ?? unavailableUpdateState(undefined, startupChannelHint)
    }
    if (!updates) {
      if (
        (action === 'view' || action === 'download-manual') &&
        startupFailure &&
        canOpenExternalManualFallback(startupChannelHint)
      ) {
        await openManualFallbackUrl(action, arg)
      }
      return unavailableUpdateState(startupFailure, startupChannelHint)
    }
    if (
      (action === 'view' || action === 'download-manual') &&
      updates.snapshot().channel === 'disabled' &&
      updates.snapshot().failure &&
      canOpenExternalManualFallback(startupChannelHint, updates.snapshot().channel)
    ) {
      await openManualFallbackUrl(action, arg)
      return updates.snapshot()
    }
    return updates.command(...args)
  })
}
