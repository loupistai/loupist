import {
  BookOpen,
  CalendarClock,
  LineChart,
  ListChecks,
  MessagesSquare,
  Network,
  Telescope,
  Wallet
} from 'lucide-react'
import type { Translate } from '@/i18n/use-translate'
import { viewLabels } from './investment-labels'
import type { SidebarTreePrefs } from './investment-view-prefs'
import type { Session } from './investment-state'
import {
  defaultChartRef,
  isPortfolioTab,
  objectEntityId,
  type WorkspaceObjectRef
} from './workspace-object-ref'
import type { ChartMode, Feed } from '../../../../shared/chart'
import type { Context } from './investment-context'

export type WorkspaceTreeChartDelta = {
  text: string
  positive: boolean
  flat?: boolean
}

export type WorkspaceTreeChartItem = {
  objectId: string
  label: string
  mode: ChartMode
  feed?: Feed
  delta?: WorkspaceTreeChartDelta
}

export type WorkspaceTreeItemRow = {
  id: string
  label: string
  icon: typeof LineChart
  busy?: boolean
  meta?: string
  mode?: ChartMode
  feed?: Feed
  delta?: WorkspaceTreeChartDelta
  selected: boolean
  onOpen: () => void
  onOpenBeside?: () => void
  expandable?: {
    expanded: boolean
    onToggle: () => void
  }
}

export function buildWorkspaceTreeRows(params: {
  t: Translate
  scope: Context | null
  lensCount?: number
  active: { contentType: string; entityId: string } | null | undefined
  sessions: readonly Session[]
  chartItems: readonly WorkspaceTreeChartItem[]
  assetCount: number
  worldProcessing?: boolean
  knowledgeEntityCount?: number
  automationsCount?: number
  automationsActive?: boolean
  hiddenSections?: SidebarTreePrefs
  expandedSections: Record<string, boolean>
  toggleSection: (key: string) => void
  openRef: (ref: WorkspaceObjectRef, beside?: boolean) => void
  openSession: (sessionId: string) => void
  openAutomations: () => void
}): WorkspaceTreeItemRow[] {
  const {
    t,
    scope,
    lensCount,
    active,
    sessions,
    chartItems,
    assetCount,
    knowledgeEntityCount,
    automationsCount,
    hiddenSections,
    expandedSections,
    toggleSection,
    openRef,
    openSession,
    openAutomations
  } = params
  const labels = viewLabels(t)
  const isSelected = (ref: WorkspaceObjectRef): boolean =>
    scope !== null &&
    active?.contentType === 'investment' &&
    active.entityId === objectEntityId(scope, ref)

  const knowledgeChildren: WorkspaceObjectRef[] = [
    { kind: 'world', objectId: 'world', label: labels.world },
    { kind: 'lens', objectId: 'lens', label: labels.lens }
  ]

  const rows: WorkspaceTreeItemRow[] = []

  rows.push(
    {
      id: 'portfolio',
      label: labels.portfolio,
      icon: Wallet,
      selected:
        scope !== null &&
        active?.contentType === 'investment' &&
        isPortfolioTab(scope, active.entityId),
      onOpen: () => openRef({ kind: 'portfolio', objectId: 'portfolio', label: labels.portfolio }),
      onOpenBeside: () =>
        openRef({ kind: 'portfolio', objectId: 'portfolio', label: labels.portfolio }, true)
    },
    {
      id: 'watchlist',
      label: labels.watch,
      icon: ListChecks,
      meta: assetCount > 0 ? String(assetCount) : undefined,
      selected: isSelected({ kind: 'watchlist', objectId: 'watch' }),
      onOpen: () => openRef({ kind: 'watchlist', objectId: 'watch', label: labels.watch }),
      onOpenBeside: () =>
        openRef({ kind: 'watchlist', objectId: 'watch', label: labels.watch }, true)
    }
  )

  if (!hiddenSections?.hideCharts) {
    const primaryChartRef = defaultChartRef(t)
    rows.push({
      id: 'charts',
      label: t('investment.tree.charts', 'Charts'),
      icon: LineChart,
      meta: chartItems.length > 0 ? String(chartItems.length) : undefined,
      selected:
        isSelected(defaultChartRef(t)) ||
        (!expandedSections.charts &&
          chartItems.some((item) => isSelected({ kind: 'chart', objectId: item.objectId }))),
      expandable: {
        expanded: expandedSections.charts,
        onToggle: () => toggleSection('charts')
      },
      onOpen: () => openRef(primaryChartRef),
      onOpenBeside: () => openRef(primaryChartRef, true)
    })
    if (expandedSections.charts) {
      for (const item of chartItems) {
        rows.push({
          id: `chart:${item.objectId}`,
          label: item.label,
          icon: LineChart,
          mode: item.mode,
          feed: item.feed,
          delta: item.delta,
          selected: isSelected({ kind: 'chart', objectId: item.objectId }),
          onOpen: () => openRef({ kind: 'chart', objectId: item.objectId, label: item.label }),
          onOpenBeside: () =>
            openRef({ kind: 'chart', objectId: item.objectId, label: item.label }, true)
        })
      }
    }
  }

  rows.push({
    id: 'knowledge',
    label: t('investment.knowledge', 'Knowledge'),
    icon: BookOpen,
    busy: !expandedSections.knowledge && params.worldProcessing,
    meta:
      knowledgeEntityCount && knowledgeEntityCount > 0 ? String(knowledgeEntityCount) : undefined,
    selected: isSelected({ kind: 'knowledge', objectId: 'knowledge' }),
    expandable: {
      expanded: expandedSections.knowledge,
      onToggle: () => toggleSection('knowledge')
    },
    onOpen: () =>
      openRef({
        kind: 'knowledge',
        objectId: 'knowledge',
        label: t('investment.knowledge', 'Knowledge')
      }),
    onOpenBeside: () =>
      openRef(
        {
          kind: 'knowledge',
          objectId: 'knowledge',
          label: t('investment.knowledge', 'Knowledge')
        },
        true
      )
  })
  if (expandedSections.knowledge) {
    for (const child of knowledgeChildren) {
      rows.push({
        id: `knowledge:${child.kind}:${child.objectId}`,
        label: child.label ?? child.objectId,
        icon: child.kind === 'world' ? Network : child.kind === 'lens' ? Telescope : BookOpen,
        busy: child.kind === 'world' && params.worldProcessing,
        meta: child.kind === 'lens' && lensCount !== undefined ? String(lensCount) : undefined,
        selected: isSelected(child),
        onOpen: () => openRef(child),
        onOpenBeside: () => openRef(child, true)
      })
    }
  }

  if (!hiddenSections?.hideSessions) {
    rows.push({
      id: 'sessions',
      label: t('investment.tree.sessions', 'Sessions'),
      icon: MessagesSquare,
      meta: String(sessions.length),
      selected: false,
      expandable: {
        expanded: expandedSections.sessions,
        onToggle: () => toggleSection('sessions')
      },
      onOpen: () => {
        if (sessions[0]) {
          openSession(sessions[0].id)
        } else {
          toggleSection('sessions')
        }
      }
    })
    if (expandedSections.sessions) {
      for (const session of sessions) {
        rows.push({
          id: `session:${session.id}`,
          label: session.label,
          icon: MessagesSquare,
          selected: active?.contentType === 'agent-session' && active.entityId === session.id,
          onOpen: () => openSession(session.id)
        })
      }
    }
  }

  if (!hiddenSections?.hideAutomations) {
    rows.push({
      id: 'automations',
      label: t('auto.components.sidebar.SidebarNav.f323383e9a', 'Automations'),
      icon: CalendarClock,
      meta: automationsCount === undefined ? undefined : String(automationsCount),
      selected: !!params.automationsActive,
      onOpen: openAutomations
    })
  }

  return rows
}
