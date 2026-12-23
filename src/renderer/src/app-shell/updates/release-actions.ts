// @protected-copy scope=file
import type { LoupistUpdateCommand, LoupistUpdateState } from '../../../../shared/loupist/updates'
import type { Translate } from '@/i18n/use-translate'
import { runLoupistUpdate } from './loupist-updates'

export function updateAction(
  { channel, status, canInstall, dismissed, version, failure }: LoupistUpdateState,
  t: Translate
) {
  const action = (command: LoupistUpdateCommand, label: string) => ({
    label:
      failure && command !== 'copy' && failure !== 'store-check'
        ? t('common.retry', 'Retry')
        : label,
    run: () => void runLoupistUpdate(command, command === 'check' ? undefined : version),
    restart: command === 'restart'
  })
  if (status === 'uncertain' || (channel === 'disabled' && failure)) {
    return action('copy', t('loupist.updates.copyDetails', 'Copy update details'))
  }
  if (dismissed && channel !== 'store') {
    return action('show', t('loupist.updates.show', 'Show update'))
  }
  if (status === 'error' || failure === 'check' || (status === 'idle' && failure)) {
    return action('check', t('common.retry', 'Retry'))
  }
  if (status === 'available') {
    if (channel === 'store') {
      return action('open-store', t('loupist.updates.openStore', 'Open Store'))
    }
    return canInstall
      ? action('download', t('loupist.updates.download', 'Download update'))
      : action('view', t('loupist.updates.view', 'View release'))
  }
  if (status === 'ready' && canInstall) {
    return action('restart', t('loupist.updates.restart', 'Restart & install'))
  }
  return null
}

export function updateHint(
  { status, channel, canInstall }: LoupistUpdateState,
  t: Translate
): string | undefined {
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
