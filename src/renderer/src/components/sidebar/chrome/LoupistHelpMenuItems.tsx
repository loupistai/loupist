import React from 'react'
import {
  BookOpen,
  ExternalLink,
  Github,
  Keyboard,
  MessageSquareText,
  RefreshCw,
  RotateCw,
  School,
  Sparkles,
  ScrollText
} from 'lucide-react'
import product from '../../../../../shared/app-lifecycle/identity/loupist-product.json'
import { LOUPIST_WHATS_NEW_ID } from '../../../../../shared/feature-education/feature-tips'
import { LoupistMark } from '../../icons/LoupistLogo'
import { DiscordIcon } from '../../icons/DiscordIcon'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { showOnboardingFromRenderer } from '../../onboarding/show-onboarding-event'
import { SetupGuideProgressRing } from '../../setup-guide/SetupGuideProgressRing'
import { useTranslate } from '@/i18n/use-translate'
import {
  useLoupistUpdateState,
  canCheckForLoupistUpdates,
  openUpdateSettings,
  runLoupistUpdate
} from '@/app-shell/updates/loupist-updates'
import { appStoreActions } from '@/store/actions'
import { openHelpLink } from './help-link-open'
import type { HelpMenuDividers, SetupMilestones } from './help-menu-controller'

const DOCS_URL = 'https://github.com/loupistai/loupist#readme'
const CHANGELOG_URL = 'https://github.com/loupistai/loupist/releases'
const GITHUB_URL = 'https://github.com/loupistai/loupist'
const DISCORD_URL = 'https://discord.gg/fzjDKHxv8Q'

export const isUpstreamHelpMenu = product.orcaReleaseServicesEnabled

function ExternalMenuItem({
  label,
  url,
  icon
}: {
  label: string
  url: string
  icon: React.ReactNode
}): React.JSX.Element {
  return (
    <DropdownMenuItem onSelect={() => openHelpLink(url)}>
      {icon}
      {label}
      <ExternalLink className="ml-auto size-3 text-muted-foreground" />
    </DropdownMenuItem>
  )
}

export function LoupistMilestonesMenuItemContent({
  milestones,
  progress = 'ring'
}: {
  milestones: SetupMilestones
  progress?: 'ring' | 'badge'
}): React.JSX.Element {
  const t = useTranslate()
  return (
    <DropdownMenuItem
      onSelect={() => appStoreActions.openModal('setup-guide', { telemetrySource: 'help_menu' })}
    >
      <LoupistMark className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      {t('auto.components.sidebar.SidebarSettingsHelpMenu.f8a2c91d4e', 'Milestones')}
      {progress === 'badge' ? (
        <span className="ml-auto rounded-full bg-muted px-1.5 text-[10px] leading-4 text-muted-foreground tabular-nums">
          {milestones.done}/{milestones.total}
        </span>
      ) : (
        <SetupGuideProgressRing
          done={milestones.done}
          total={milestones.total}
          sizeClassName="size-4"
          className="ml-auto"
        />
      )}
    </DropdownMenuItem>
  )
}

export function LoupistHelpMenuItems({
  milestones,
  dividers,
  isRestartingOrca,
  onRestartOrca,
  onOpenFeedback,
  lastShowOnboardingAtRef
}: {
  milestones: SetupMilestones | null
  dividers: HelpMenuDividers
  isRestartingOrca: boolean
  onRestartOrca: () => void
  onOpenFeedback: () => void
  lastShowOnboardingAtRef: React.RefObject<number>
}): React.JSX.Element {
  const t = useTranslate()
  const openSettingsPage = appStoreActions.openSettingsPage
  const openSettingsTarget = appStoreActions.openSettingsTarget
  const updates = useLoupistUpdateState()
  const manualUpdates = updates.channel !== 'disabled' && updates.canCheck !== false
  const pending = updates.status === 'ready'

  const handleShowOnboarding = (): void => {
    const now = Date.now()
    if (now - lastShowOnboardingAtRef.current < 500) {
      return
    }
    lastShowOnboardingAtRef.current = now
    void showOnboardingFromRenderer()
  }

  const openShortcutsSettings = (): void => {
    openSettingsTarget({ pane: 'shortcuts', repoId: null })
    openSettingsPage()
  }

  const innerSeparator = dividers === 'default' ? <DropdownMenuSeparator /> : null

  return (
    <>
      <DropdownMenuItem onSelect={openShortcutsSettings}>
        <Keyboard className="size-3.5" />
        {t('auto.components.sidebar.SidebarSettingsHelpMenu.e565171a7c', 'Keyboard Shortcuts')}
      </DropdownMenuItem>
      {innerSeparator}
      {product.hostedServicesEnabled && (
        <DropdownMenuItem onSelect={onOpenFeedback}>
          <MessageSquareText className="size-3.5" />
          {t('auto.components.sidebar.SidebarSettingsHelpMenu.4cf5b868d7', 'Send Feedback')}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem
        onSelect={() => {
          appStoreActions.markFeatureTipsSeen([LOUPIST_WHATS_NEW_ID])
          appStoreActions.openModal('feature-tips', {
            source: 'help_menu',
            tipId: LOUPIST_WHATS_NEW_ID
          })
        }}
      >
        <Sparkles className="size-3.5" />
        {t('loupist.whatsNew.label', 'What’s new in Loupist')}
      </DropdownMenuItem>
      {milestones ? <LoupistMilestonesMenuItemContent milestones={milestones} /> : null}
      <DropdownMenuItem
        className="whitespace-nowrap"
        onClick={handleShowOnboarding}
        onSelect={handleShowOnboarding}
      >
        <School className="size-3.5" />
        {t('auto.components.sidebar.SidebarSettingsHelpMenu.b7e4d2a19c', 'Onboarding')}
      </DropdownMenuItem>
      <ExternalMenuItem
        label={t('auto.components.sidebar.SidebarSettingsHelpMenu.cdc87f897e', 'Docs')}
        url={DOCS_URL}
        icon={<BookOpen className="size-3.5" />}
      />
      {(updates.channel === 'mac' || updates.channel === 'nsis') && (
        <ExternalMenuItem
          label={t('auto.components.sidebar.SidebarSettingsHelpMenu.5f83d86d92', 'Changelog')}
          url={CHANGELOG_URL}
          icon={<ScrollText className="size-3.5" />}
        />
      )}
      {innerSeparator}
      <ExternalMenuItem
        label={t('auto.components.sidebar.SidebarSettingsHelpMenu.5687ab246a', 'GitHub')}
        url={GITHUB_URL}
        icon={<Github className="size-3.5" />}
      />
      {product.hostedServicesEnabled && (
        <DropdownMenuItem onSelect={() => openHelpLink(DISCORD_URL)}>
          <DiscordIcon className="size-3.5" />
          {t('auto.components.sidebar.SidebarSettingsHelpMenu.eb9884e55b', 'Discord')}
          <ExternalLink className="ml-auto size-3 text-muted-foreground" />
        </DropdownMenuItem>
      )}
      {manualUpdates && (
        <DropdownMenuItem
          disabled={!pending && !updates.dismissed && !canCheckForLoupistUpdates(updates)}
          onSelect={() => {
            if (pending || (updates.status === 'available' && updates.dismissed)) {
              openUpdateSettings()
              if (updates.dismissed) {
                void runLoupistUpdate('show', updates.version)
              }
              return
            }
            void runLoupistUpdate('check')
          }}
        >
          {updates.status === 'checking' ? (
            <LoadingSpinner className="size-3.5" />
          ) : (
            <RefreshCw className="size-3.5" />
          )}
          {pending && updates.version
            ? t('settings.about.status.ready', '{{version}} ready', { version: updates.version })
            : pending || (updates.status === 'available' && updates.dismissed)
              ? t('loupist.updates.show', 'Show update')
              : t(
                  'auto.components.sidebar.SidebarSettingsHelpMenu.29c56f30ee',
                  'Check for Updates'
                )}
        </DropdownMenuItem>
      )}
      {product.hostedServicesEnabled || manualUpdates ? innerSeparator : null}
      <DropdownMenuItem
        onSelect={onRestartOrca}
        disabled={
          isRestartingOrca || updates.status === 'restarting' || updates.status === 'downloading'
        }
      >
        <RotateCw className="size-3.5" />
        {t('auto.components.sidebar.SidebarSettingsHelpMenu.ad3d3ed7f1', 'Restart Loupist')}
      </DropdownMenuItem>
    </>
  )
}
