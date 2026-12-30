// @protected-copy scope=file
import type { LoupistUpdateCommand, LoupistUpdateState } from '../../../../shared/loupist/updates'
import type { Translate } from '@/i18n/use-translate'
import { runLoupistUpdate } from './loupist-updates'

export type UpdateActionSpec = {
  command: LoupistUpdateCommand
  label: string
  run: () => void
  restart: boolean
}

export function manualFallbackAction(
  { channel, version, failure }: LoupistUpdateState,
  t: Translate
): UpdateActionSpec[] {
  if (channel === 'store' || (channel === 'disabled' && !failure)) {
    return []
  }
  const isMac =
    channel === 'mac' ||
    (channel === 'disabled' && typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform))
  if (isMac) {
    return [
      {
        command: 'download-manual',
        label: t('loupist.updates.downloadDmg', 'Download official DMG'),
        run: () => void runLoupistUpdate('download-manual', version),
        restart: false
      }
    ]
  }
  return [
    {
      command: 'download-manual',
      label: t('loupist.updates.downloadInstaller', 'Download installer'),
      run: () => void runLoupistUpdate('download-manual', version),
      restart: false
    },
    {
      command: 'view',
      label: t('loupist.updates.view', 'View release'),
      run: () => void runLoupistUpdate('view', version),
      restart: false
    }
  ]
}

export function updateAction(
  state: LoupistUpdateState,
  t: Translate,
  options?: { inSettings?: boolean }
): UpdateActionSpec | null {
  const { channel, status, canInstall, dismissed, version, failure, canCheck } = state
  const action = (command: LoupistUpdateCommand, label: string): UpdateActionSpec => ({
    command,
    label:
      failure &&
      command !== 'copy' &&
      command !== 'restart' &&
      command !== 'relaunch' &&
      command !== 'open-store' &&
      command !== 'download-manual' &&
      failure !== 'store-check'
        ? t('common.retry', 'Retry')
        : label,
    run: () =>
      void runLoupistUpdate(
        command,
        command === 'check' || command === 'relaunch' || command === 'open-store'
          ? undefined
          : version
      ),
    restart: command === 'restart'
  })
  if (failure === 'replaced') {
    return action('relaunch', t('loupist.updates.relaunch', 'Relaunch Loupist'))
  }
  if (failure === 'signature' && channel !== 'store') {
    return action(
      'download-manual',
      channel === 'nsis'
        ? t('loupist.updates.downloadInstaller', 'Download installer')
        : t('loupist.updates.downloadDmg', 'Download official DMG')
    )
  }
  if (channel === 'store') {
    if (
      status === 'available' ||
      failure === 'store-check' ||
      failure === 'store-open' ||
      status === 'error' ||
      (options?.inSettings && canCheck === false)
    ) {
      return action('open-store', t('loupist.updates.openStore', 'Open Microsoft Store'))
    }
    return null
  }
  if (status === 'uncertain' || (channel === 'disabled' && failure)) {
    return action('copy', t('loupist.updates.copyDetails', 'Copy update details'))
  }
  if (dismissed && !options?.inSettings) {
    return action('show', t('loupist.updates.show', 'Show update'))
  }
  if (status === 'idle' && failure === 'writable') {
    return action('download-manual', t('loupist.updates.downloadDmg', 'Download official DMG'))
  }
  if (status === 'ready' && canInstall) {
    if (failure === 'check' && !options?.inSettings) {
      return action('check', t('common.retry', 'Retry'))
    }
    return action('restart', t('loupist.updates.restart', 'Restart & install'))
  }
  if (status === 'error' || failure === 'check' || (status === 'idle' && failure)) {
    return action('check', t('common.retry', 'Retry'))
  }
  if (status === 'available') {
    if (channel === 'nsis') {
      return action('download-manual', t('loupist.updates.downloadInstaller', 'Download installer'))
    }
    return canInstall
      ? action('download', t('loupist.updates.download', 'Download update'))
      : action('download-manual', t('loupist.updates.downloadDmg', 'Download official DMG'))
  }
  return null
}

export function updateHint(
  { status, channel, canInstall, failure, installOnQuit, storeProductId }: LoupistUpdateState,
  t: Translate
): string | undefined {
  if (
    channel === 'store' &&
    (failure === 'store-check' ||
      failure === 'store-open' ||
      failure === 'unexpected' ||
      status === 'error')
  ) {
    const productHint = t(
      'loupist.updates.storeProductIdHint',
      'Search for product ID {{productId}} in Microsoft Store.',
      { productId: storeProductId ?? '9PNDL3CWJSB4' }
    )
    return failure === 'store-open'
      ? productHint
      : [
          t(
            'loupist.updates.storeCheckFallbackHint',
            'Open Microsoft Store directly to check for updates.'
          ),
          productHint
        ].join(' ')
  }
  if (failure === 'signature') {
    return t(
      'loupist.updates.signatureHint',
      'Download the official installer from GitHub Releases to reinstall Loupist safely.'
    )
  }
  if (status === 'ready' && installOnQuit) {
    return t(
      'loupist.updates.installOnQuitHint',
      'Loupist will install this update the next time you quit completely, unless you cancel or restart sooner.'
    )
  }
  if (status === 'ready') {
    return t(
      'loupist.updates.save',
      'Save your work before restarting. Loupist will close all windows to install the update.'
    )
  }
  if (status !== 'available') {
    return undefined
  }
  if (channel === 'store') {
    return t(
      'loupist.updates.storeHint',
      'Quit Loupist when you’re ready so the Store can update it.'
    )
  }
  if (channel === 'nsis') {
    return [
      t(
        'loupist.updates.unsigned',
        'The Windows installer is unsigned. Before running it, compare its SHA-256 checksum with SHA256SUMS on GitHub. A match checks the file, but can’t confirm who published it.'
      ),
      t('loupist.updates.quitBefore', 'Use Quit Completely before running the installer.')
    ].join(' ')
  }
  return canInstall
    ? t('loupist.updates.consent', 'Download now and choose when to restart and install.')
    : t('loupist.updates.manual', 'Download the disk image from GitHub to update Loupist manually.')
}
