// @protected-copy scope=file
import { useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import type { LoupistUpdateCommand, LoupistUpdateState } from '../../../../shared/loupist/updates'
import type { Translate } from '@/i18n/use-translate'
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
    disconnect = () => {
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

export function canCheckForLoupistUpdates({ channel, status }: LoupistUpdateState): boolean {
  return (
    (channel === 'nsis' || channel === 'mac') &&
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
  if (!api || (state.channel !== 'mac' && state.channel !== 'nsis')) {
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
    command === 'check' ? !canCheckForLoupistUpdates(state) : !version || version !== state.version
  ) {
    return
  }
  const result = await (
    command === 'check' ? api.command(command) : api.command(command, version)
  ).catch(() => null)
  if (result?.status === 'uncertain') {
    toast.error(getLoupistUpdateLabel(result, translate))
  } else if (command === 'restart' && result?.restartDeferred === 'waiting') {
    toast.info(getLoupistUpdateLabel(result, translate))
  } else if (command === 'restart' && result?.status === 'ready') {
    toast.info(
      translate(
        'loupist.updates.deferred',
        'Restart paused. Save your work, finish active tasks and close other Loupist windows before trying again.'
      )
    )
  } else if (!result || result.status === 'error') {
    toast.error(
      translate(
        'loupist.updates.failed',
        'Loupist couldn’t complete the update request. Try again later.'
      )
    )
  } else if (command === 'dismiss' && result.dismissed) {
    toast.info(
      translate(
        'loupist.updates.snoozed',
        'This version is hidden for 24 hours. Newer releases can still appear.'
      )
    )
  } else if (command === 'check' && result.status === 'current') {
    toast.success(translate('loupist.updates.current', 'Loupist is up to date.'))
  }
}

export function getLoupistUpdateLabel(
  { channel, status, version, restartDeferred }: LoupistUpdateState,
  t: Translate
): string {
  if (channel === 'store') {
    return t('loupist.updates.store', 'Updates are managed by Microsoft Store.')
  }
  if (restartDeferred === 'waiting') {
    return t('loupist.updates.waiting', 'Loupist will restart after active work finishes.')
  }
  if (restartDeferred === 'review' && (status === 'ready' || status === 'available')) {
    return t(
      'loupist.updates.pausedVersion',
      'Update {{version}} was paused to keep your work running.',
      { version }
    )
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
      return t(
        'loupist.updates.uncertain',
        'Loupist could not confirm the update. It may install when you quit. Save your work first.'
      )
    case 'restarting':
      return t('loupist.updates.restarting', 'Preparing to restart Loupist…')
    case 'downloading':
      return t('loupist.updates.downloading', 'Downloading Loupist {{version}}…', { version })
    case 'ready':
      return t('loupist.updates.ready', 'Loupist {{version}} is ready to install', { version })
    case 'available':
      return t('loupist.updates.available', 'Loupist {{version}} is available', { version })
    case 'idle':
      return t('loupist.updates.manualCheck', 'Check GitHub for a newer version of Loupist.')
  }
}
