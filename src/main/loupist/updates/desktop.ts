import { app, ipcMain, powerMonitor, type IpcMainInvokeEvent } from 'electron'
import type { LoupistUpdateState } from '../../../shared/loupist/updates'
import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import type { AgentStatusIpcPayload } from '../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { isFullTrustUIRendererMainFrame } from '../../ipc/ui'
import { mainWindow } from '../../window/app-window-registry'
import { sendToMainWindow } from '../../window/app-window-routing'
import { ReleaseSession } from '../../updater/lifecycle/release-session'
import type { ReleaseSessionOptions } from '../../updater/lifecycle/release-source'
import { traceLifecycle } from '../../updater/lifecycle/update-trace'
import {
  prepareLoupistShipItStaging,
  releaseThisProcessShipItOwners
} from '../../updater/mac-install/shipit-leftover-recovery'
import { isQuittingForUpdate } from '../../updater/updater-service-slot'
import { quitProcess } from '../../startup/quit/process-quit-request'
import { restartApp } from '../../startup/quit/app-relaunch'
import { sealWrites } from '../write-barrier'
import { programMode } from '../program-mode'
import {
  copyRedactedUpdateDiagnostics,
  isStoreRuntime,
  openManualFallbackUrl,
  unavailableUpdateState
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
let resumeCleanup: (() => void) | undefined
let resumeCheckTimer: NodeJS.Timeout | undefined
let armedInstallRunning = false

function wirePowerResume(session: ReleaseSession): void {
  resumeCleanup?.()
  const onResume = (): void => {
    if (resumeCheckTimer) {
      return
    }
    resumeCheckTimer = setTimeout(() => {
      resumeCheckTimer = undefined
      void session.checkAutomatically()
    }, 3_000)
    resumeCheckTimer.unref()
  }
  powerMonitor.on('resume', onResume)
  resumeCleanup = () => {
    clearTimeout(resumeCheckTimer)
    resumeCheckTimer = undefined
    powerMonitor.off('resume', onResume)
  }
}

async function connect(hooks: Hooks): Promise<ReleaseSession | undefined> {
  if (!product.updateEngineEnabled || product.orcaReleaseServicesEnabled) {
    return undefined
  }
  const qa = await rehearsalEnabled()
  const policy = qa
    ? { channel: 'mac' as const, canInstall: true, refusal: undefined }
    : await desktopUpdatePolicy(app, hooks.serve)
  if (policy.refusal) {
    traceLifecycle(policy.refusal)
  }
  const profile = app.getPath('userData')
  const current = app.getVersion()
  const publish = (state: LoupistUpdateState) => sendToMainWindow('loupist-updates:changed', state)
  if (process.platform === 'darwin' && policy.channel !== 'store') {
    void prepareLoupistShipItStaging({ registerOwner: false })
  }
  const recovery =
    process.platform === 'darwin' && policy.channel !== 'store'
      ? await reconcileUpdate(profile, current)
      : undefined
  if (recovery) {
    traceLifecycle(recovery)
  }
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
    app.once('will-quit', () => {
      resumeCleanup?.()
      session.stop()
      if (process.platform === 'darwin' && !isQuittingForUpdate()) {
        void releaseThisProcessShipItOwners()
      }
    })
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
  app.once('will-quit', () => {
    resumeCleanup?.()
    if (process.platform === 'darwin' && !isQuittingForUpdate()) {
      void releaseThisProcessShipItOwners()
    }
  })
  if (
    policy.channel === 'mac' &&
    policy.canInstall &&
    recovery !== 'uncertain' &&
    source.loadCachedMacUpdate
  ) {
    void source.loadCachedMacUpdate(current).then((cached) => {
      if (cached && activeSession === session && session.snapshot().status !== 'restarting') {
        session.hydrateCachedDownload(cached.release, cached.downloaded)
      }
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
    sendToMainWindow('loupist-updates:changed', unavailableUpdateState('unexpected'))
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

export function tryStartArmedInstallOnQuit(): boolean {
  if (armedInstallRunning || !activeSession?.hasArmedInstallOnQuit()) {
    return false
  }
  const session = activeSession
  armedInstallRunning = true
  void session
    .runArmedInstallOnQuit()
    .then(
      (result) => {
        if (result === 'fallback-quit') {
          quitProcess()
        } else if (typeof result === 'object' && result.kind === 'hard-blocked') {
          mainWindow()?.webContents.send('loupist-updates:refused', result.code)
        }
      },
      () => {
        quitProcess()
      }
    )
    .finally(() => {
      armedInstallRunning = false
    })
  return true
}

function trusted(event: IpcMainInvokeEvent): boolean {
  return isFullTrustUIRendererMainFrame(event) && event.sender === mainWindow()?.webContents
}

export function registerLoupistUpdateHandlers(): void {
  ipcMain.handle('loupist-updates:state', async (event, ...args: unknown[]) => {
    if (!trusted(event) || args.length !== 0) {
      return unavailableUpdateState()
    }
    const updates = await service
    return updates?.snapshot() ?? unavailableUpdateState(startupFailure)
  })
  ipcMain.handle('loupist-updates:command', async (event, ...args: unknown[]) => {
    if (!trusted(event)) {
      return unavailableUpdateState()
    }
    const [action, arg] = args
    if (args.length === 1 && action === 'copy') {
      return copyRedactedUpdateDiagnostics(await service, startupFailure, () => trusted(event))
    }
    if (action === 'check' && !service && lastHooks) {
      service = startConnect(lastHooks)
    }
    const updates = await service
    if (!trusted(event)) {
      return unavailableUpdateState()
    }
    if (action === 'relaunch' && args.length <= 2) {
      if (updates?.snapshot().failure === 'replaced') {
        await restartApp('installed-bundle-replaced')
      }
      return updates?.snapshot() ?? unavailableUpdateState()
    }
    if (!updates) {
      if (
        (action === 'view' || action === 'download-manual') &&
        !isStoreRuntime() &&
        startupFailure
      ) {
        await openManualFallbackUrl(action, arg)
      }
      return unavailableUpdateState(startupFailure)
    }
    if (
      (action === 'view' || action === 'download-manual') &&
      updates.snapshot().channel === 'disabled' &&
      updates.snapshot().failure &&
      !isStoreRuntime()
    ) {
      await openManualFallbackUrl(action, arg)
      return updates.snapshot()
    }
    return updates.command(...args)
  })
}
