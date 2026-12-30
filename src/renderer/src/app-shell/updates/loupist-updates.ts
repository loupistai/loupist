// @protected-copy scope=file
import { agentCliUpdateBusy } from '../../../../shared/agent-launch/installation/agent-cli-update-runs'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import type { LoupistUpdateCommand, LoupistUpdateState } from '../../../../shared/loupist/updates'
import { appStoreActions } from '@/store/actions'
import { translate } from '@/i18n/i18n'
import { isMainWindow } from '@/lib/workspace/ownership/window-ownership-identity'
import { isWebClientLocation } from '../platform/web-client-location'
import { failureLabel } from './loupist-update-copy'

export {
  failureLabel,
  formatBlockerSummary,
  formatRetryAfterTime,
  getLoupistUpdateLabel,
  getUpdateModeDescription,
  interruptLabel
} from './loupist-update-copy'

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

export function isUpdateNoticeHidden(snapshot: LoupistUpdateState): boolean {
  if (snapshot.failure === 'signature' || snapshot.status === 'uncertain') {
    return false
  }
  if (snapshot.dismissed) {
    return true
  }
  return (
    !snapshot.failure &&
    (snapshot.status === 'idle' || snapshot.status === 'current' || snapshot.status === 'checking')
  )
}

export function useUpdateNoticeVisible(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => !isUpdateNoticeHidden(state),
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

export async function copyUpdateChecksum(sha256: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(sha256)
    toast.success(translate('loupist.updates.sha256Copied', 'SHA-256 checksum copied.'))
  } catch {
    toast.error(failureLabel('unexpected', translate))
  }
}

function isCommandAllowed(command: LoupistUpdateCommand, arg?: string): boolean {
  if (command === 'copy') {
    return true
  }
  if (command === 'view' || command === 'download-manual') {
    return state.channel !== 'store' && (state.channel !== 'disabled' || Boolean(state.failure))
  }
  if (command === 'relaunch') {
    return state.failure === 'replaced'
  }
  if (command === 'open-store') {
    return state.channel === 'store'
  }
  if (state.channel === 'disabled') {
    return false
  }
  if (command === 'enable' || command === 'disable' || command === 'set-mode') {
    return true
  }
  if (command === 'cancel-download') {
    return state.status === 'downloading'
  }
  if (command === 'confirm' || command === 'cancel') {
    return Boolean(arg && arg === state.review?.token)
  }
  if (command === 'check') {
    return canCheckForLoupistUpdates(state)
  }
  if (command === 'dismiss') {
    return state.failure !== 'signature' && state.status !== 'uncertain'
  }
  if (command === 'show') {
    return state.channel === 'store' || Boolean(state.version && arg === state.version)
  }
  return state.channel !== 'store' && Boolean(arg && arg === state.version)
}

export async function runLoupistUpdate(
  command: LoupistUpdateCommand,
  version?: string
): Promise<void> {
  const api = desktopUpdates()
  if (!api || !isCommandAllowed(command, version)) {
    return
  }
  if (command === 'copy') {
    try {
      await api.command(command)
      toast.success(translate('loupist.updates.detailsCopied', 'Update details copied.'))
    } catch {
      toast.error(failureLabel('unexpected', translate))
    }
    return
  }
  if (command === 'enable' || command === 'disable' || command === 'set-mode') {
    await api.command(command, version).catch(() => {
      toast.error(
        translate('loupist.updates.saveFailed', 'Couldn’t save your update preference. Try again.')
      )
    })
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
  } else if (
    command === 'check' &&
    result.status === 'current' &&
    !result.failure &&
    result.lastCheckFromCache !== true
  ) {
    toast.success(translate('loupist.updates.current', 'Loupist is up to date.'))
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
