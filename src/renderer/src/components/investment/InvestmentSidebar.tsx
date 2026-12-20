import { useEffect, useState, type ReactNode } from 'react'
import { Check, ChevronDown, FolderOpen, Folders, Plus, ArrowLeft } from 'lucide-react'
import { useAppStoreFields, useAppStoreKey } from '@/store/use-app-store-keys'
import { useAppStore } from '@/store'
import { WorktreeCardsIntroNotice } from '../sidebar/workspace-card/template/WorktreeCardsIntroNotice'
import { selectActiveTabBucket } from '@/store/slices/tabs/active-tab-selection'
import { appStoreActions } from '@/store/actions'
import { useTranslate } from '@/i18n/use-translate'
import { activateWorktreeFromSidebar } from '@/lib/workspace/activation/sidebar-worktree-activation'
import { BOTS_GROUP_KEY } from '../../../../shared/sidebar-list/sections/group-keys'
import { openWorkspaceCreationComposerWithTourHandoff } from '../contextual-tours/workspace-creation-tour-handoff'
import { openWorkspaceAutomations } from '../automations/open-workspace-automations'
import { useBotHostLabel } from '../bots/use-bot-host-label'
import { useBotGroupForWorkspace } from '../bots/bot-workspace'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator
} from '../ui/dropdown-menu'
import {
  resolveInvestmentContextSnapshot,
  useInvestmentContext,
  type Context
} from './investment-context'
import { useSidebarTreePrefs } from './investment-view-prefs'
import { workspaceKey } from './investment-state'
import { WorkspaceObjectTree, WorkspaceObjectRows } from './WorkspaceObjectTree'
import { buildWorkspaceTreeRows } from './workspace-object-tree-rows'
import { openWorkspaceObject } from './workspace-object-opener'
import { useResearchWorkspaces, type ResearchWorkspace } from './use-research-workspaces'

type Props = {
  kind: Context['kind']
  onOpen: () => void
  children?: (onSelect: () => void, listVisible: boolean) => ReactNode
  showList?: boolean
}

export default function InvestmentSidebar(props: Props) {
  const scope = useInvestmentContext(true)
  const hidden = useAppStoreKey('collapsedGroups', (groups) => groups.has(BOTS_GROUP_KEY))
  const onOpen = () => {
    if (useAppStore.getState().activeView === 'automations') {
      appStoreActions.closeAutomationsPage()
    }
    props.onOpen()
  }
  if (props.kind === 'bot') {
    return !hidden && scope?.kind === 'bot' ? (
      <WorkspaceObjectTree key={workspaceKey(scope)} scope={scope} onOpen={onOpen} />
    ) : null
  }
  return <ResearchSidebar {...props} scope={scope} onOpen={onOpen} />
}

function ResearchSidebar({ scope, children, showList, onOpen }: Props & { scope: Context | null }) {
  const t = useTranslate()
  const spaces = useResearchWorkspaces()
  const activeWorkspaceKey = useAppStoreFields(
    ['activeWorktreeId', 'activeWorkspaceKey'],
    selectActiveTabBucket
  )
  const group = useBotGroupForWorkspace(activeWorkspaceKey)
  const project = scope?.kind === 'project' ? scope : null
  const [managing, setManaging] = useState(false)
  const lastResearch = useAppStoreFields(
    ['worktreeNavHistory', 'worktreeNavHistoryIndex'],
    (state) => {
      if (project) {
        return null
      }
      for (let i = state.worktreeNavHistoryIndex; i >= 0; i--) {
        const entry = state.worktreeNavHistory[i]
        if (typeof entry !== 'string') {
          continue
        }
        const matches = spaces.filter((space) => space.id === entry)
        if (matches.length === 1) {
          return matches[0]
        }
      }
      return null
    }
  )
  const reveal = useAppStoreKey('pendingRevealSidebarRow')
  const revealWorkspace = useAppStoreKey('pendingRevealWorktree')
  useEffect(() => {
    if (reveal || revealWorkspace) {
      setManaging(true)
    }
  }, [reveal, revealWorkspace])
  const current = project
    ? spaces.find((s) => s.id === project.workspace && s.host === project.host)
    : (lastResearch ?? spaces[0])
  const canReturn = !!(scope?.kind === 'bot' || group) && !!current
  const compact = !showList && !managing && (!!project || canReturn)
  const switcher = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          className="min-w-0 flex-1 justify-start"
          aria-label={t('investment.sidebar.switch', 'Switch research workspace · {{name}}', {
            name: current?.name ?? project?.workspaceName ?? ''
          })}
        >
          <FolderOpen className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{current?.name ?? project?.workspaceName}</span>
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-60">
        {spaces.map((space) => (
          <DropdownMenuItem
            key={JSON.stringify([space.id, space.host])}
            onSelect={() => {
              onOpen()
              void activateWorktreeFromSidebar(space.id, space.host, { revealInSidebar: false })
            }}
          >
            <Check className={space === current ? 'size-3.5' : 'size-3.5 invisible'} />
            <ResearchMenuName space={space} />
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => openWorkspaceCreationComposerWithTourHandoff()}>
          <Plus className="size-3.5" />
          {t('auto.components.sidebar.SidebarHeader.92154beb7e', 'New workspace')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setManaging(true)}>
          <Folders className="size-3.5" />
          {t('investment.sidebar.manage', 'Manage projects and workspaces')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
  return (
    <>
      {managing && (project || canReturn) && (
        <Button
          variant="ghost"
          size="sm"
          className="mx-2 justify-start"
          onClick={() => setManaging(false)}
        >
          <ArrowLeft className="size-3.5" />
          {t('investment.sidebar.back', 'Back to Research')}
        </Button>
      )}
      <div className={compact ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
        {!compact && managing && <WorktreeCardsIntroNotice />}
        {children?.(() => {
          setManaging(false)
          onOpen()
        }, !compact)}
      </div>
      <div
        data-research-links={compact ? '' : undefined}
        className={compact ? 'flex min-h-0 flex-auto flex-col' : 'hidden'}
      >
        {project ? (
          <WorkspaceObjectTree
            key={workspaceKey(project)}
            scope={project}
            switcher={switcher}
            onOpen={onOpen}
          />
        ) : canReturn && current ? (
          <ResearchLinks space={current} onOpen={onOpen}>
            {switcher}
          </ResearchLinks>
        ) : null}
      </div>
    </>
  )
}

function ResearchLinks({
  space,
  onOpen,
  children
}: {
  space: ResearchWorkspace
  onOpen: () => void
  children: ReactNode
}) {
  const t = useTranslate()
  const [prefs] = useSidebarTreePrefs()
  const [knowledge, setKnowledge] = useState(true)
  const activate = () => {
    onOpen()
    void activateWorktreeFromSidebar(space.id, space.host, { revealInSidebar: false })
    const active = resolveInvestmentContextSnapshot(useAppStore.getState())
    return active?.kind === 'project' &&
      active.host === space.host &&
      active.workspace === space.id &&
      active.instance === space.instance
      ? active
      : null
  }
  const rows = buildWorkspaceTreeRows({
    t,
    scope: null,
    active: null,
    sessions: [],
    chartItems: [],
    assetCount: 0,
    hiddenSections: { ...prefs, hideSessions: true },
    expandedSections: { knowledge, charts: false },
    toggleSection: (key) => {
      if (key === 'knowledge') {
        setKnowledge(!knowledge)
      } else {
        activate()
      }
    },
    openRef: (ref, beside) => {
      const target = activate()
      if (target) {
        openWorkspaceObject(target, ref, beside ? 'open-beside' : 'focus', { kind: 'user' })
      }
    },
    openSession: activate,
    openAutomations: () => {
      if (activate()) {
        openWorkspaceAutomations()
      }
    }
  })
  return (
    <nav
      className="flex min-h-0 flex-1 flex-col px-2 py-2 text-worktree-sidebar-foreground"
      aria-label={t('investment.sidebar.research', 'Research')}
    >
      <div className="mb-1 flex items-center px-1">{children}</div>
      <WorkspaceObjectRows rows={rows} fill />
    </nav>
  )
}

function ResearchMenuName({ space }: { space: ResearchWorkspace }) {
  const host = useBotHostLabel(space.host)
  const detail = [host, space.detail].filter(Boolean).join(' · ')
  return (
    <span className="min-w-0 break-words">
      {space.name}
      {detail && <span className="block break-all text-xs text-muted-foreground">{detail}</span>}
    </span>
  )
}
