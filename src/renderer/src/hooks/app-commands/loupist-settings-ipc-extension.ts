import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { mobileCompanionEnabled } from '../../../../shared/app-lifecycle/identity/loupist-mobile-companion'

export { mobileCompanionEnabled as loupistMobileCompanionEnabled }

export function dispatchLoupistLensSwitcherShortcut(
  options: { openOnly?: boolean } | undefined,
  activeModal: string
): boolean {
  return (
    !options?.openOnly &&
    activeModal === 'none' &&
    !window.dispatchEvent(new Event('loupist:toggle-lens-switcher', { cancelable: true }))
  )
}

export function getLoupistUnpairedDeviceToastOptions(): {
  id: string
  description: string
  duration: number
  action: { label: string; onClick: () => void }
} {
  return {
    id: 'unpaired-device-auth-failure',
    description: translate(
      'loupist.pairing.repair',
      'If this was your client, pair it again in Settings → Remote Loupist Servers.'
    ),
    // Why: main emits this recovery path once per session, so it must remain visible until acted on or dismissed.
    duration: Infinity,
    action: {
      label: translate('loupist.pairing.openServers', 'Open server settings'),
      onClick: () => {
        const store = useAppStore.getState()
        store.openSettingsTarget({
          pane: 'servers',
          sectionId: 'share-computer',
          repoId: null
        })
        store.openSettingsPage()
      }
    }
  }
}

export function shouldSkipLoupistPairingNotification(notification: { scope?: string }): boolean {
  return !mobileCompanionEnabled && notification.scope === 'mobile'
}
