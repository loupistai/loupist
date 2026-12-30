// @protected-copy scope=file
import type {
  InterruptCode,
  LifecycleFailure,
  LoupistUpdateBlocker,
  LoupistUpdateMode,
  LoupistUpdateState
} from '../../../../shared/loupist/updates'
import { getIntlLocale } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'

export function formatRetryAfterTime(retryAfterAt?: number): string | undefined {
  if (!retryAfterAt || !Number.isFinite(retryAfterAt) || retryAfterAt <= Date.now()) {
    return undefined
  }
  return new Intl.DateTimeFormat(getIntlLocale(), { hour: '2-digit', minute: '2-digit' }).format(
    new Date(retryAfterAt)
  )
}

export function formatBlockerSummary(
  blockers: readonly LoupistUpdateBlocker[] | undefined,
  t: Translate
): string | undefined {
  if (!blockers?.length) {
    return undefined
  }
  const counts = { window: 0, server: 0, browser: 0, unknown: 0 }
  for (const blocker of blockers) {
    counts[blocker.kind] += 1
  }
  const parts: string[] = []
  if (counts.window > 0) {
    parts.push(t('loupist.updates.blockerWindow', 'Window ({{count}})', { count: counts.window }))
  }
  if (counts.server > 0) {
    parts.push(
      t('loupist.updates.blockerServer', 'Background server ({{count}})', { count: counts.server })
    )
  }
  if (counts.browser > 0) {
    parts.push(
      t('loupist.updates.blockerBrowser', 'Browser helper ({{count}})', { count: counts.browser })
    )
  }
  if (counts.unknown > 0) {
    parts.push(
      t('loupist.updates.blockerOther', 'Other process ({{count}})', { count: counts.unknown })
    )
  }
  return parts.length > 0
    ? t('loupist.updates.blockersDetected', 'Still running: {{items}}', {
        items: parts.join(', ')
      })
    : undefined
}

export function getUpdateModeDescription(
  mode: LoupistUpdateMode,
  channel: LoupistUpdateState['channel'],
  t: Translate
): string {
  if (mode === 'manual') {
    return t(
      'loupist.updates.modeManualDesc',
      'Check for updates only when you click Check for updates.'
    )
  }
  if (mode === 'auto-download') {
    return t(
      'loupist.updates.modeAutoDownloadDesc',
      'Check and download verified updates in the background. Never restarts automatically.'
    )
  }
  return channel === 'nsis'
    ? t(
        'loupist.updates.modeNotifyNsisDesc',
        'Check GitHub at launch and every 4 hours. Installer downloads stay manual.'
      )
    : t(
        'loupist.updates.frequency',
        'Check GitHub at launch and every 4 hours. Downloads are always manual.'
      )
}

export function getLoupistUpdateLabel(
  { channel, status, version, failure, progress, installOnQuit, retryAfterAt }: LoupistUpdateState,
  t: Translate
): string {
  if (failure === 'check') {
    const time = formatRetryAfterTime(retryAfterAt)
    if (time) {
      return t(
        'loupist.updates.rateLimitedUntil',
        'GitHub rate limit reached. Try again after {{time}}.',
        { time }
      )
    }
  }
  if (failure) {
    return failureLabel(failure, t)
  }
  if (channel === 'disabled') {
    return t('loupist.updates.unavailable', 'Updates aren’t available in this build.')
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
      return installOnQuit
        ? t(
            'loupist.updates.installOnQuitStatus',
            'Loupist {{version}} will install when you quit',
            {
              version
            }
          )
        : t('loupist.updates.ready', 'Loupist {{version}} is ready to install', { version })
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
    case 'terminal':
      return t('loupist.updates.terminal', 'Local terminal')
    case 'ssh':
      return t('loupist.updates.ssh', 'SSH terminal')
  }
}
