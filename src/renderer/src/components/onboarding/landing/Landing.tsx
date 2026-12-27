import { appStoreActions } from '@/store/actions'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useEffect, useEffectEvent, useMemo, useState } from 'react'
import { AlertTriangle, ExternalLink, FolderPlus, Sparkles, X } from 'lucide-react'
import { useAppStore } from '../../../store/index'
import type { Repo } from '../../../../../shared/repository/repo-types'
import {
  dismissPreflightIssue,
  githubProjectKeys,
  isPreflightIssueDismissed
} from './landing-preflight-dismissal'
import { useShortcutKeyDetails } from '@/lib/keyboard/useShortcutLabel'
import { useTranslate } from '@/i18n/use-translate'
import type { PreflightIssue } from './landing-preflight-issues'
import { useLandingPreflightRuntime } from './landing-preflight-runtime'
import { openAppHttpLink } from '@/lib/browser/navigation/app-http-link-open'
import {
  LANDING_ACTION_BUTTON_CLASS,
  LandingBrand,
  LandingShortcutList,
  type LandingShortcutItem
} from './landing-layout'
import {
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import { folderWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'

function dismissedPreflightIssueIds(issues: PreflightIssue[], repos: readonly Repo[]): Set<string> {
  return new Set(
    issues
      .filter((issue) => issue.dismissible && isPreflightIssueDismissed(issue.id, repos))
      .map((issue) => issue.id)
  )
}

function PreflightBanner({
  issues,
  repos
}: {
  issues: PreflightIssue[]
  repos: readonly Repo[]
}): React.JSX.Element | null {
  const t = useTranslate()
  // Recheck dismissals when the GitHub project set changes so expired nudges can reappear.
  const githubKey = githubProjectKeys(repos).join('|')
  const [dismissed, setDismissed] = useState<Set<string>>(() =>
    dismissedPreflightIssueIds(issues, repos)
  )

  // Reseed only when GitHub projects change; issues identity is stable and would reset transient dismissals each render.
  const reseedDismissed = useEffectEvent(() =>
    setDismissed(dismissedPreflightIssueIds(issues, repos))
  )
  useEffect(() => {
    reseedDismissed()
  }, [githubKey])

  const visibleIssues = issues.filter((issue) => !dismissed.has(issue.id))
  if (visibleIssues.length === 0) {
    return null
  }

  const dismiss = (issue: PreflightIssue): void => {
    dismissPreflightIssue(issue.id, repos)
    setDismissed((prev) => new Set(prev).add(issue.id))
  }

  return (
    // Keep setup nudges narrow and muted; the styleguide reserves warning/error framing for actual problems.
    <div className="w-full max-w-sm space-y-1.5 rounded-lg border border-border bg-muted/40 p-3 @max-xs:p-2">
      {visibleIssues.map((issue) => (
        <div
          key={issue.id}
          className="flex items-start gap-3 rounded-md px-1 py-1.5 first:pt-0 last:pb-0 @max-xs:grid @max-xs:grid-cols-[1fr_auto] @max-xs:gap-1"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-warning-text/80" />
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="text-[13px] font-medium leading-snug text-foreground">{issue.title}</p>
            <p className="text-xs leading-snug text-muted-foreground">{issue.description}</p>
            <button
              className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-4 hover:underline cursor-pointer"
              onClick={(event) => openAppHttpLink(issue.fixUrl, { event })}
            >
              {issue.fixLabel}
              <ExternalLink className="size-3" />
            </button>
          </div>
          {issue.dismissible && (
            <button
              className="-mr-1 -mt-0.5 shrink-0 rounded p-1 text-muted-foreground/70 transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
              onClick={() => dismiss(issue)}
              aria-label={t('auto.components.Landing.preflightDismiss', 'Dismiss')}
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

export default function Landing(): React.JSX.Element {
  const t = useTranslate()
  const repos = useAppStoreKey('repos')
  const folderWorkspaces = useAppStoreKey('folderWorkspaces')
  const openModal = appStoreActions.openModal
  const setActiveWorktree = appStoreActions.setActiveWorktree

  const moveUpLabel = t('auto.components.Landing.moveUpWorkspace', 'Move up workspace')
  const moveDownLabel = t('auto.components.Landing.moveDownWorkspace', 'Move down workspace')
  const hasProjects = repos.length > 0 || folderWorkspaces.length > 0

  // Probe the active execution host, including remote runtimes.
  const { preflightIssues } = useLandingPreflightRuntime()

  const createWorktreeShortcut = useShortcutKeyDetails('workspace.create')
  const previousWorktreeShortcut = useShortcutKeyDetails('worktree.navigateUp')
  const nextWorktreeShortcut = useShortcutKeyDetails('worktree.navigateDown')
  const shortcuts = useMemo<LandingShortcutItem[]>(() => {
    return [
      {
        id: 'create',
        shortcut: createWorktreeShortcut,
        action: t('auto.components.NewWorkspaceComposerModal.createWorkspace', 'Create workspace')
      },
      { id: 'up', shortcut: previousWorktreeShortcut, action: moveUpLabel },
      { id: 'down', shortcut: nextWorktreeShortcut, action: moveDownLabel }
    ]
  }, [
    moveUpLabel,
    moveDownLabel,
    createWorktreeShortcut,
    nextWorktreeShortcut,
    previousWorktreeShortcut,
    t
  ])

  const openInDefaultWorkspace = (): void => {
    const state = useAppStore.getState()
    if (!state.activeWorkspaceKey && !state.activeWorktreeId) {
      const firstFolder = selectFolderWorkspaces(state)?.[0]
      if (firstFolder) {
        setActiveWorktree(folderWorkspaceKey(firstFolder.id))
      } else {
        const firstRepo = state.repos[0]
        const worktreeId = firstRepo
          ? (selectWorktreesByRepo(state)[firstRepo.id]?.[0]?.id ?? null)
          : null
        if (worktreeId) {
          setActiveWorktree(worktreeId)
        }
      }
    }
  }

  return (
    <div className="absolute inset-0 @container grid grid-cols-1 grid-rows-[1fr_auto_1fr] justify-items-center scrollbar-sleek overflow-auto bg-background wrap-anywhere">
      <div className="row-start-2 w-full min-w-0 max-w-lg px-6 @max-xs:px-2">
        <div className="flex flex-col items-center gap-4 py-8 @max-xs:gap-3 @max-xs:py-4">
          <LandingBrand />

          {preflightIssues.length > 0 && <PreflightBanner issues={preflightIssues} repos={repos} />}

          <p className="text-center text-sm text-muted-foreground">
            {hasProjects
              ? t(
                  'auto.components.Landing.9c00bd4adf',
                  'Select a workspace from the sidebar to begin.'
                )
              : t('landing.welcomeSubtitle', 'Start researching with an agent or open a folder.')}
          </p>

          <div className="flex max-w-full flex-wrap items-center justify-center gap-2.5 @max-xs:w-full @max-xs:flex-col">
            {hasProjects ? (
              <button className={LANDING_ACTION_BUTTON_CLASS} onClick={openInDefaultWorkspace}>
                <Sparkles className="size-3.5" />
                {t('onboarding.welcome.startBlank', 'Start blank')}
              </button>
            ) : null}
            <button className={LANDING_ACTION_BUTTON_CLASS} onClick={() => openModal('add-repo')}>
              <FolderPlus className="size-3.5" />
              {t('landing.openFolder', 'Open folder')}
            </button>
          </div>

          <LandingShortcutList shortcuts={shortcuts} />
        </div>
      </div>
    </div>
  )
}
