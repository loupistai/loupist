// @protected-copy scope=file
import { agentCliUpdateBusy } from '../../../../shared/agent-launch/installation/agent-cli-update-runs'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import type {
  InterruptCode,
  LifecycleFailure,
  LoupistUpdateCommand,
  LoupistUpdateState
} from '../../../../shared/loupist/updates'
import type { Translate } from '@/i18n/use-translate'
import { appStoreActions } from '@/store/actions'
import { translate } from '@/i18n/i18n'
import { isMainWindow } from '@/lib/workspace/ownership/window-ownership-identity'
import { isWebClientLocation } from '../platform/web-client-location'

const disabled: LoupistUpdateState = { channel: 'disabled', status: 'idle' }
let state = disabled
const listeners = new Set<() => void>()
let disconnect: (() => void) | undefined

function desktopUpdates() {
  if (
    !isMainWindow() ||
    isWebClientLocation() ||
    !window.api ||
    !('loupistUpdates' in window.api)
  ) {
    return undefined
  }
  return window.api.loupistUpdates
}

function publish(next: LoupistUpdateState): void {
  state = next
  for (const listener of listeners) {
    listener()
  }
}

function subscribe(listener: () => void): () => void {
  const api = desktopUpdates()
  if (!api) {
    return () => {}
  }
  listeners.add(listener)
  if (!disconnect) {
    // A pushed change takes precedence over the initial snapshot, even if the reply is late.
    let waiting = true
    const unsubscribe = api.onChanged((next) => {
      waiting = false
      publish(next)
    })
    const refused = api.onRefused?.((code) => {
      if (state.status !== 'restarting' && state.failure !== code) {
        toast.error(failureLabel(code, translate))
      }
    })
    disconnect = () => {
      refused?.()
      waiting = false
      unsubscribe()
    }
    void api.getState().then(
      (next) => {
        if (waiting) {
          publish(next)
        }
      },
      () => {}
    )
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      disconnect?.()
      disconnect = undefined
      state = disabled
    }
  }
}

export function useLoupistUpdateState(): LoupistUpdateState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => disabled
  )
}

export function useUpdateNoticeVisible(): boolean {
  return useSyncExternalStore(
    subscribe,
    () =>
      !!state.failure ||
      (state.status !== 'idle' && state.status !== 'current' && state.status !== 'checking'),
    () => false
  )
}

export function openUpdateSettings(): void {
  appStoreActions.openSettingsTarget({
    pane: 'general',
    repoId: null,
    sectionId: 'loupist-updates',
    hostScope: { kind: 'local' }
  })
  appStoreActions.openSettingsPage()
}

export function canCheckForLoupistUpdates({
  channel,
  status,
  canCheck
}: LoupistUpdateState): boolean {
  return (
    channel !== 'disabled' &&
    canCheck !== false &&
    status !== 'checking' &&
    status !== 'downloading' &&
    status !== 'restarting' &&
    status !== 'uncertain'
  )
}

export async function runLoupistUpdate(
  command: LoupistUpdateCommand,
  version?: string
): Promise<void> {
  const api = desktopUpdates()
  if (!api) {
    return
  }
  if (command === 'copy') {
    await api.command(command).catch(() => toast.error(failureLabel('unexpected', translate)))
    return
  }
  if (state.channel === 'disabled') {
    return
  }
  if (command === 'enable' || command === 'disable') {
    await api.command(command).catch(() => {
      toast.error(
        translate('loupist.updates.saveFailed', 'Couldn’t save your update preference. Try again.')
      )
    })
    return
  }
  if (
    command === 'confirm' || command === 'cancel'
      ? !version || version !== state.review?.token
      : command === 'check'
        ? !canCheckForLoupistUpdates(state)
        : state.channel !== 'store' && (!version || version !== state.version)
  ) {
    return
  }
  const result = await api.command(command, version).catch(() => null)
  if (!result) {
    toast.error(
      translate(
        'loupist.updates.failed',
        'Loupist couldn’t complete the update request. Try again later.'
      )
    )
  } else if (command === 'check' && result.status === 'current') {
    toast.success(translate('loupist.updates.current', 'Loupist is up to date.'))
  }
}

export function getLoupistUpdateLabel(
  { channel, status, version, failure, progress }: LoupistUpdateState,
  t: Translate
): string {
  if (failure) {
    return failureLabel(failure, t)
  }
  if (channel === 'store' && status === 'idle') {
    return t('loupist.updates.store', 'Updates are managed by Microsoft Store.')
  }
  if (channel === 'store' && status === 'available') {
    return t('loupist.updates.storeAvailable', 'Update available in Microsoft Store')
  }
  switch (status) {
    case 'current':
      return t('loupist.updates.current', 'Loupist is up to date.')
    case 'checking':
      return t('loupist.updates.checking', 'Checking for updates…')
    case 'error':
      return t(
        'loupist.updates.failed',
        'Loupist couldn’t complete the update request. Try again later.'
      )
    case 'uncertain':
      return failureLabel('uncertain', t)
    case 'restarting':
      return t('loupist.updates.restarting', 'Preparing to restart Loupist…')
    case 'downloading':
      return t('sidebarPill.dl', 'Downloading {{p}}%', { p: Math.round(progress?.percent ?? 0) })
    case 'ready':
      return t('loupist.updates.ready', 'Loupist {{version}} is ready to install', { version })
    case 'available':
      return t('loupist.updates.available', 'Loupist {{version}} is available', { version })
    case 'idle':
      return t('loupist.updates.manualCheck', 'Check GitHub for a newer version of Loupist.')
  }
}

export function failureLabel(code: LifecycleFailure, t: Translate): string {
  switch (code) {
    case 'order-review':
      return t('loupist.updates.orderReview', 'Finish the order confirmation first.')
    case 'order-submit':
      return t('loupist.updates.orderSubmit', 'Wait for the broker’s reply before quitting.')
    case 'draft-commit':
      return t('loupist.updates.draftCommit', 'Wait for the draft to finish saving.')
    case 'mcp-review':
      return t('loupist.updates.mcpReview', 'Finish reviewing the MCP server first.')
    case 'instance':
      return t('loupist.updates.instance', 'Quit the other copy of Loupist and try again.')
    case 'probe':
      return t('loupist.updates.probe', 'Couldn’t check for other copies of Loupist. Try again.')
    case 'writable':
      return t('loupist.updates.writable', 'Move Loupist to a writable Applications folder.')
    case 'signature':
      return t('loupist.updates.signature', 'The app signature is invalid. Reinstall Loupist.')
    case 'replaced':
      return t('loupist.updates.replaced', 'The app changed on disk. Reopen Loupist.')
    case 'artifact':
      return t('loupist.updates.artifact', 'The update failed verification. Download it again.')
    case 'checkpoint':
      return t(
        'loupist.updates.checkpoint',
        'A window couldn’t save its state. Check all windows and retry.'
      )
    case 'busy':
      return t('loupist.updates.busy', 'A restart or shutdown is already in progress.')
    case 'changed':
      return t('loupist.updates.changed', 'Active work changed. Review it again.')
    case 'saving':
      return t('loupist.updates.saving', 'Saving is taking too long. Try again.')
    case 'parking':
      return t('loupist.updates.parking', 'Couldn’t stop My code safely. Check running programs.')
    case 'restore':
      return t('loupist.updates.restore', 'Check My code and restart any stopped programs.')
    case 'shipit':
      return t(
        'loupist.updates.shipit',
        'Couldn’t prepare the macOS installer. Reopen Loupist and retry.'
      )
    case 'handoff':
      return t('loupist.updates.handoff', 'Couldn’t save the update record. Check free disk space.')
    case 'interrupted':
      return t(
        'loupist.updates.interrupted',
        'The last update didn’t finish. Check for updates again.'
      )
    case 'uncertain':
      return t(
        'loupist.updates.uncertain',
        'Installation couldn’t be confirmed. Save your work and reopen Loupist.'
      )
    case 'download':
      return t(
        'loupist.updates.downloadFailed',
        'Download failed. Check your connection and try again.'
      )
    case 'check':
      return t('loupist.updates.check', 'Couldn’t check GitHub. Try again later.')
    case 'store-check':
      return t('loupist.updates.storeCheckFailed', 'Couldn’t check Microsoft Store.')
    case 'store-open':
      return t('loupist.updates.storeOpenFailed', 'Couldn’t open Microsoft Store.')
    case 'preferences':
      return t('loupist.updates.preferences', 'Couldn’t save the update preference.')
    case 'unexpected':
      return t('loupist.updates.unexpected', 'Update failed. Copy update details for support.')
  }
}

export function interruptLabel(code: InterruptCode, t: Translate): string {
  switch (code) {
    case 'agent':
      return t('loupist.updates.agent', 'Agent')
    case 'automation':
      return t('loupist.updates.automation', 'Automation')
    case 'scheduled':
      return t('loupist.updates.scheduled', 'Scheduled program')
    case 'daemon':
      return t('loupist.updates.daemon', 'Running program')
    case 'extraction':
      return t('loupist.updates.extraction', 'World extraction')
    case 'approval':
      return t('loupist.updates.approval', 'Pending approval')
    case 'settings':
      return t('loupist.updates.settings', 'Unsaved settings in window')
    case 'chart':
      return t('loupist.updates.chart', 'Unsaved chart script in window')
  }
}

export function useLocalCliUpdateBusy() {
  return useAppStoreKey('agentCliUpdates', (agentCliUpdates) => {
    const runs = agentCliUpdates.get('')?.runs
    return runs
      ? Object.values(runs).some((run) => agentCliUpdateBusy({ run: run ?? null }))
      : false
  })
}
