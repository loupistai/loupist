import { useAppStoreKey, useAppStoreFields } from '@/store/use-app-store-keys'
import { appStoreActions } from '@/store/actions'
import { toast } from 'sonner'
import product from '../../../../shared/app-lifecycle/identity/loupist-product.json'
import { LoupistAppIcon } from '@/components/icons/LoupistLogo'
import { useCallback, useEffect, useState } from 'react'
import { Check, Moon, Sparkles, Sun, Monitor } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store/index'
import { applyDocumentTheme } from '@/app-shell/appearance/document-theme'
import { resolvePaintedTheme } from '@/app-shell/appearance/terminal-app-theme'
import { getAgentCatalog } from '@/lib/agent-catalog/agent-catalog'
import { addAppKeyListener, removeAppKeyListener } from '@/lib/keyboard/app-keyboard-router'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  ONBOARDING_FINAL_STEP,
  ONBOARDING_FLOW_VERSION
} from '../../../../shared/onboarding/onboarding-defaults'
import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'
import type { OnboardingState } from '../../../../shared/onboarding/onboarding-state-types'
import type { TuiAgent } from '../../../../shared/agent-launch/catalog/tui-agent'
import { OnboardingLanguageSwitcher } from './OnboardingLanguageSwitcher'
import { useOnboardingLanguageOffer } from './use-onboarding-language-offer'
import { OnboardingLanguageLoading } from './OnboardingLanguageLoading'
import {
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'

export function LoupistWelcomeFlow({
  onboarding,
  onOnboardingChange
}: {
  onboarding: OnboardingState
  onOnboardingChange: (state: OnboardingState) => void
}): React.JSX.Element {
  const t = useTranslate()
  const settings = useAppStoreKey('settings')
  const updateSettings = appStoreActions.updateSettings
  const detectedAgentIds = useAppStoreKey('detectedAgentIds')
  const isDetectingAgents = useAppStoreFields(
    ['isDetectingAgents', 'isRefreshingAgents'],
    (s) => s.isDetectingAgents || s.isRefreshingAgents
  )
  const [selectedAgent, setSelectedAgent] = useState<TuiAgent | null>(
    settings?.defaultTuiAgent && settings.defaultTuiAgent !== 'blank'
      ? settings.defaultTuiAgent
      : null
  )
  const [theme, setTheme] = useState<GlobalSettings['theme']>(settings?.theme ?? 'dark')
  const [languagePickerOpen, setLanguagePickerOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const languageOffer = useOnboardingLanguageOffer(onboarding.lastCompletedStep)

  const catalog = getAgentCatalog()
  const detectedAgents = (detectedAgentIds ?? []).map((id) => {
    const info = catalog.find((entry) => entry.id === id)
    return { id, label: info?.label ?? id }
  })

  const selectTheme = (nextTheme: GlobalSettings['theme']): void => {
    setTheme(nextTheme)
    if (settings) {
      applyDocumentTheme(resolvePaintedTheme({ ...settings, theme: nextTheme }))
    }
    void updateSettings({ theme: nextTheme })
  }

  const finishOnboarding = useCallback(async (): Promise<void> => {
    if (busy) {
      return
    }
    setBusy(true)
    try {
      await updateSettings({
        theme,
        ...(selectedAgent ? { defaultTuiAgent: selectedAgent } : {})
      })
      const nextState = await window.api.onboarding.update({
        flowVersion: ONBOARDING_FLOW_VERSION,
        closedAt: Date.now(),
        outcome: 'completed',
        lastCompletedStep: ONBOARDING_FINAL_STEP,
        checklist: { dismissed: true }
      })
      onOnboardingChange(nextState)

      const storeState = useAppStore.getState()
      if (!storeState.activeWorkspaceKey && !storeState.activeWorktreeId) {
        const firstFolder = selectFolderWorkspaces(storeState)?.[0]
        if (firstFolder) {
          storeState.setActiveWorktree(folderWorkspaceKey(firstFolder.id))
        } else {
          const firstRepo = storeState.repos[0]
          const worktreeId = firstRepo
            ? (selectWorktreesByRepo(storeState)[firstRepo.id]?.[0]?.id ?? null)
            : null
          if (worktreeId) {
            storeState.setActiveWorktree(worktreeId)
          }
        }
      }
    } catch {
      toast.error(
        t('investment.chart.openFailed', 'Could not open the research workspace. Try again.')
      )
    }
    setBusy(false)
  }, [busy, onOnboardingChange, selectedAgent, theme, updateSettings, t])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !languagePickerOpen) {
        event.preventDefault()
        void finishOnboarding()
      }
    }
    addAppKeyListener('keydown', onKeyDown)
    return () => removeAppKeyListener('keydown', onKeyDown)
  }, [finishOnboarding, languagePickerOpen])

  if (!settings) {
    return <OnboardingLanguageLoading />
  }

  return (
    <TooltipProvider skipDelayDuration={0}>
      <div
        className="fixed inset-0 z-[100] flex items-center justify-center overflow-hidden bg-black/50 p-4 text-foreground"
        data-onboarding-overlay
      >
        <div
          className="absolute inset-x-0 top-0 h-8"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        />
        <section
          role="dialog"
          aria-label={t(
            'auto.components.onboarding.OnboardingFlow.277ba45540',
            'Loupist onboarding'
          )}
          aria-modal="true"
          data-onboarding-modal
          className="relative flex w-full max-w-[640px] flex-col gap-6 rounded-xl border border-border bg-card p-6 text-card-foreground shadow-floating sm:p-8"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 text-base font-semibold tracking-tight">
              <LoupistAppIcon className="size-7 shrink-0" alt="" aria-hidden="true" />
              <span>{product.name}</span>
            </div>
            <OnboardingLanguageSwitcher
              label={t('settings.appearance.language.title', 'Language')}
              offer={languageOffer}
              open={languagePickerOpen}
              onOpenChange={setLanguagePickerOpen}
            />
          </div>

          <header className="space-y-2">
            <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t('onboarding.welcome.eyebrow', 'My Research')}
            </p>
            <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
              {t('auto.components.onboarding.OnboardingFlow.1b5e182e9f', 'Welcome to Loupist')}
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {t(
                'onboarding.welcome.subtitle',
                'Explore charts, evidence graphs, and portfolios locally with zero account, Git, or broker setup.'
              )}
            </p>
          </header>

          <div className="space-y-2">
            <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t('onboarding.welcome.appearance', 'Appearance')}
            </p>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  {
                    id: 'dark',
                    label: t('onboarding.welcome.themeDark', 'Loupist Dark'),
                    icon: Moon
                  },
                  {
                    id: 'light',
                    label: t('onboarding.welcome.themeLight', 'Loupist Light'),
                    icon: Sun
                  },
                  {
                    id: 'system',
                    label: t('onboarding.welcome.systemTheme', 'System'),
                    icon: Monitor
                  }
                ] as const
              ).map((option) => {
                const Icon = option.icon
                const active = theme === option.id
                return (
                  <Button
                    key={option.id}
                    type="button"
                    size="sm"
                    variant={active ? 'secondary' : 'outline'}
                    aria-pressed={active}
                    data-theme-choice={option.id}
                    className="justify-start"
                    onClick={() => selectTheme(option.id)}
                  >
                    <Icon className="size-3.5" />
                    <span className="truncate">{option.label}</span>
                  </Button>
                )
              })}
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                {t('onboarding.welcome.agents', 'Detected local agents')}
              </p>
              {isDetectingAgents ? (
                <span className="text-2xs text-muted-foreground">
                  {t('onboarding.welcome.scanning', 'Checking…')}
                </span>
              ) : null}
            </div>
            {detectedAgents.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {detectedAgents.map((agent) => {
                  const active = selectedAgent === agent.id
                  return (
                    <Button
                      key={agent.id}
                      type="button"
                      size="xs"
                      variant={active ? 'secondary' : 'outline'}
                      aria-pressed={active}
                      onClick={() => setSelectedAgent(active ? null : agent.id)}
                    >
                      {active ? <Check className="size-3" /> : null}
                      <span>{agent.label}</span>
                    </Button>
                  )
                })}
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                <span>
                  {t(
                    'onboarding.welcome.noAgents',
                    'No local agent CLI required to start. Connect Codex, Claude, Gemini, Grok, or Pi any time in Settings.'
                  )}
                </span>
                <Badge variant="outline">{t('onboarding.welcome.optional', 'Optional')}</Badge>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
            <Button
              type="button"
              size="default"
              data-entry-choice="start"
              disabled={busy}
              onClick={() => void finishOnboarding()}
            >
              <Sparkles className="size-4" />
              {t('onboarding.welcome.startBlank', 'Start blank')}
            </Button>
          </div>
        </section>
      </div>
    </TooltipProvider>
  )
}
