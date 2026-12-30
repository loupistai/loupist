import { app, ipcMain, clipboard, type IpcMainInvokeEvent } from 'electron'
import type { LoupistUpdateState } from '../../../shared/loupist/updates'
import { isFullTrustUIRendererMainFrame } from '../../ipc/ui'
import { mainWindow } from '../../window/app-window-registry'
import { sendToMainWindow } from '../../window/app-window-routing'
import { microsoftStore } from './store'
import { desktopUpdateChannel } from './policy'
import { updatePreferences } from './preferences'
import { ReleaseSession } from '../../updater/lifecycle/release-session'
import type { ReleaseSessionOptions } from '../../updater/lifecycle/release-source'
import { traceLifecycle, flushLifecycleTrace } from '../../updater/lifecycle/update-trace'
import { LoupistReleaseFeedAdapter } from './release-source'
import { reconcileUpdate, updateHandoff } from './handoff'
import { updateDetails } from '../../../shared/loupist/update-details'
import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import type { AgentStatusIpcPayload } from '../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { sealWrites } from '../write-barrier'
import { programMode } from '../program-mode'
import { rehearsalEnabled } from './rehearsal-policy'

type Hooks = {
  serve: boolean
  agents: () => readonly AgentStatusIpcPayload[]
  preserveState: () => Promise<void>
}

const unavailable: LoupistUpdateState = { channel: 'disabled', status: 'idle' }
let service: Promise<ReleaseSession | undefined> | undefined

async function connect(hooks: Hooks) {
  if (!product.updateEngineEnabled || product.orcaReleaseServicesEnabled) {
    return
  }
  const qa = await rehearsalEnabled()
  let refused: 'writable' | 'signature' | undefined
  const channel = qa
    ? 'mac'
    : await desktopUpdateChannel(app, hooks.serve, (code) => {
        refused = code
        traceLifecycle(code)
      })
  const profile = app.getPath('userData')
  const current = app.getVersion()
  const publish = (state: LoupistUpdateState) => sendToMainWindow('loupist-updates:changed', state)
  const recovery =
    process.platform === 'darwin' && channel !== 'store'
      ? await reconcileUpdate(profile, current)
      : undefined
  if (recovery) {
    traceLifecycle(recovery)
  }
  if (channel === 'store' || channel === 'disabled') {
    const session = new ReleaseSession({
      channel,
      current,
      initialStatus: recovery === 'uncertain' ? 'uncertain' : 'idle',
      publish,
      failure: refused ?? (recovery === 'installed' ? undefined : recovery),
      trace: traceLifecycle,
      source: null,
      store: channel === 'store' && process.windowsStore ? microsoftStore : undefined
    })
    app.once('will-quit', () => session.stop())
    return session
  }
  const source = qa
    ? (await import('./rehearsal')).rehearsalSource()
    : new LoupistReleaseFeedAdapter(channel === 'mac')
  const { sourceUpdater } = await import('../../updater/updater-service')
  const options: ReleaseSessionOptions = {
    channel,
    current,
    initialStatus: recovery === 'uncertain' ? 'uncertain' : 'idle',
    source,
    trace: traceLifecycle,
    failure: refused ?? (recovery === 'installed' ? undefined : recovery),
    preferences: await updatePreferences(profile),
    publish
  }
  return sourceUpdater.useReleaseSource(options, {
    ...hooks,
    settled: programMode.settled,
    sealWrites,
    verifyHost: () => source.verifyHost(),
    handoff: (version, digest) => updateHandoff(profile, current, version, digest)
  })
}

export function attachLoupistUpdates(hooks: Hooks): void {
  service ??= connect(hooks).catch(() => {
    traceLifecycle('unexpected')
    service = undefined
    sendToMainWindow('loupist-updates:changed', { ...unavailable, failure: 'unexpected' })
    return undefined
  })
}

function trusted(event: IpcMainInvokeEvent): boolean {
  return isFullTrustUIRendererMainFrame(event) && event.sender === mainWindow()?.webContents
}

export function registerLoupistUpdateHandlers(): void {
  ipcMain.handle('loupist-updates:state', async (event, ...args: unknown[]) => {
    if (!trusted(event) || args.length !== 0) {
      return unavailable
    }
    return (await service)?.snapshot() ?? unavailable
  })
  ipcMain.handle('loupist-updates:command', async (event, ...args: unknown[]) => {
    if (!trusted(event)) {
      return unavailable
    }
    const updates = await service
    if (!updates || !trusted(event)) {
      return unavailable
    }
    if (args.length === 1 && args[0] === 'copy') {
      await flushLifecycleTrace()
      const events = await updateDetails(app.getPath('userData'))
      if (trusted(event)) {
        clipboard.writeText(events.join('\n'))
      }
      return updates.snapshot()
    }
    return updates.command(...args)
  })
}
