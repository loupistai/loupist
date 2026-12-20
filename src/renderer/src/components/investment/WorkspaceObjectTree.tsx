import { useAppStoreEntry, useAppStoreKey } from '@/store/use-app-store-keys'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { Button } from '../ui/button'
import { useInvestment, type Context } from './investment-context'
import { viewLabels } from './investment-labels'
import { useSidebarTreePrefs } from './investment-view-prefs'
import { useSavedCharts } from './use-saved-charts'
import { formatWatchQuote } from './watch-quote-format'
import type { WorkspaceObjectRef } from './workspace-object-ref'
import {
  buildWorkspaceTreeRows,
  type WorkspaceTreeChartItem,
  type WorkspaceTreeItemRow
} from './workspace-object-tree-rows'
import { WorkspaceObjectTreeHeader } from './WorkspaceObjectTreeHeader'
import { useWorldQueue, worldQueueSize } from './world-processor/use-world-queue'
import { WorkspaceObjectTreeRow } from './WorkspaceObjectTreeRow'
import {
  useWorkspaceTreeResize,
  WorkspaceObjectTreeResizeHandle
} from './WorkspaceObjectTreeResizeHandle'
import { openWorkspaceAutomations } from '../automations/open-workspace-automations'
import { useWorkspaceAutomationCount } from '../automations/workspace-automation-scope'

export function WorkspaceObjectTree({
  scope,
  switcher,
  onOpen
}: {
  scope: Context
  switcher?: React.ReactNode
  onOpen: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const locale = useIntlLocale()
  const model = useInvestment(scope)
  const { active, sessions, assets } = model
  const labels = viewLabels(t)
  const [treeOpen, setTreeOpen] = useState(scope.kind === 'project')
  const [treePrefs, setTreePrefs] = useSidebarTreePrefs()
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({
    sessions: true,
    charts: true,
    knowledge: true
  })

  const queue = useWorldQueue(scope.host === 'local' ? scope.workspace : '')
  const count = useWorkspaceAutomationCount(scope)
  const automationsActive = useAppStoreKey('activeView', (view) => view === 'automations')
  const { containerRef, isResizing, startResize, normalizedSaved } = useWorkspaceTreeResize({
    treeOpen,
    savedHeight: switcher ? null : treePrefs.treeHeight,
    onChangeHeight: (treeHeight) => setTreePrefs({ treeHeight })
  })

  const toggleSection = (key: string): void => {
    setExpandedSections((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const openRef = (ref: WorkspaceObjectRef, beside = false): void => {
    onOpen()
    model.openObject(ref, beside ? 'open-beside' : 'focus', { kind: 'user' })
  }

  const [lensState, setLensState] = useState<{ workspace: string; count: number }>()
  const [knowledgeEntityState, setKnowledgeEntityState] = useState<
    { workspace: string; count: number } | undefined
  >(undefined)
  useEffect(() => {
    const loupistApi = scope.host === 'local' ? window.api?.loupist : undefined
    if (!loupistApi) {
      return
    }
    const workspaceId = scope.workspace
    let mounted = true
    let ticket = 0
    const refresh = () => {
      ticket += 1
      const sequence = ticket
      void loupistApi
        .lens?.({ selector: `id:${workspaceId}`, lens: { action: 'status' } })
        .catch(() => undefined)
        .then((result) => {
          if (mounted && sequence === ticket) {
            setLensState(
              result &&
                typeof result === 'object' &&
                'pages' in result &&
                typeof result.pages === 'number'
                ? { workspace: workspaceId, count: result.pages }
                : undefined
            )
          }
        })
      void loupistApi
        .worldQuery({
          selector: `id:${workspaceId}`,
          mode: 'neighborhood',
          limit: 1,
          requestId: createNonSecureContextUuid()
        })
        .then((page) => {
          if (mounted && sequence === ticket) {
            setKnowledgeEntityState({ workspace: workspaceId, count: page.entityCount })
          }
        })
        .catch(() => {
          if (mounted && sequence === ticket) {
            setKnowledgeEntityState(undefined)
          }
        })
    }
    refresh()
    const stop = loupistApi.subscribe((notice) => {
      if (
        notice.workspace === workspaceId &&
        notice.domain === 'knowledge' &&
        !notice.chatKnowledge
      ) {
        refresh()
      }
    })
    return () => {
      mounted = false
      stop()
    }
  }, [scope.host, scope.workspace])
  const tabs = useAppStoreEntry('unifiedTabsByWorktree', scope.workspace)
  const activeGroup = useAppStoreEntry('activeGroupIdByWorktree', scope.workspace)
  const { directory, watch } = useSavedCharts(scope, ({ objectRef, reveal, summary }) => {
    if (!reveal || (reveal.reply && Date.now() >= reveal.reply.expiresAt)) {
      return
    }
    const { sessionId, reply } = reveal
    const sourceGroupId = sessionId
      ? tabs?.find((tab) => tab.entityId === sessionId)?.groupId
      : activeGroup
    const placement = sourceGroupId
      ? model.openObject(
          {
            kind: 'chart',
            objectId: objectRef.id,
            revision: reveal.revision,
            label: summary?.name
          },
          'reveal',
          sessionId
            ? { kind: 'agent', sessionId, sourceGroupId }
            : { kind: 'local-cli', sourceGroupId }
        )
      : ({ status: 'rejected', reason: 'invalid-origin' } as const)
    if (reply) {
      window.api?.assets?.replyChartPlacement(reply.requestId, placement)
    }
  })
  const recover = directory?.recover
  const chartItems = useMemo((): WorkspaceTreeChartItem[] => {
    return (directory?.charts ?? []).map((chart) => {
      const quote = formatWatchQuote(
        chart.close == null ? undefined : { price: chart.close, changePercent: chart.delta },
        locale
      )
      return {
        objectId: chart.id,
        label: chart.name,
        mode: chart.mode,
        feed: chart.feed,
        delta: quote?.deltaText
          ? {
              text: quote.deltaText,
              positive: quote.direction === 'up',
              flat: quote.direction === 'flat'
            }
          : undefined
      }
    })
  }, [directory, locale])

  const rows = buildWorkspaceTreeRows({
    t,
    scope,
    lensCount:
      scope.host === 'local' && lensState?.workspace === scope.workspace
        ? lensState.count
        : undefined,
    active: automationsActive ? null : active,
    sessions,
    chartItems,
    assetCount: watch && typeof watch === 'object' ? watch.entries.length : assets.length,
    worldProcessing: worldQueueSize(queue) > 0,
    knowledgeEntityCount:
      scope.host === 'local' && knowledgeEntityState?.workspace === scope.workspace
        ? knowledgeEntityState.count
        : undefined,
    automationsCount: count,
    automationsActive,
    hiddenSections: treePrefs,
    expandedSections,
    toggleSection,
    openRef,
    openSession: (sessionId) => {
      onOpen()
      model.returnTo(sessionId)
    },
    openAutomations: () => {
      onOpen()
      openWorkspaceAutomations()
    }
  })

  return (
    <nav
      ref={containerRef}
      aria-label={t('investment.inThisWorkspace', 'In this workspace')}
      data-workspace-object-tree=""
      className={cn(
        'relative flex flex-col px-2 py-2 text-worktree-sidebar-foreground',
        switcher ? 'min-h-0 flex-1' : 'shrink-0 border-t border-worktree-sidebar-section-divider'
      )}
    >
      {treeOpen && !switcher ? (
        <WorkspaceObjectTreeResizeHandle
          containerRef={containerRef}
          savedHeight={normalizedSaved}
          isResizing={isResizing}
          onStartResize={startResize}
          onChangeHeight={(treeHeight) => setTreePrefs({ treeHeight })}
        />
      ) : null}
      <WorkspaceObjectTreeHeader
        switcher={switcher}
        scopeTitle={scope.title}
        setupLabel={labels.setup}
        treeOpen={treeOpen}
        onToggleTreeOpen={() => setTreeOpen((prev) => !prev)}
        treePrefs={treePrefs}
        setTreePrefs={setTreePrefs}
        onOpenRef={(ref) => openRef(ref)}
      />

      {treeOpen && recover && (
        <Button variant="ghost" size="xs" onClick={recover}>
          {t('investment.data.restoreCharts', 'Review charts from this path')}
        </Button>
      )}
      {treeOpen ? (
        <WorkspaceObjectRows
          rows={rows}
          fill={!!switcher || normalizedSaved !== null || isResizing}
        />
      ) : null}
    </nav>
  )
}

export function WorkspaceObjectRows({
  rows,
  fill
}: {
  rows: WorkspaceTreeItemRow[]
  fill: boolean
}) {
  const treeRef = useRef<HTMLDivElement>(null)
  const handleTreeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const items = Array.from(
      treeRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []
    )
    const currentIndex =
      event.target instanceof HTMLElement
        ? items.indexOf(event.target.closest('[role="treeitem"]')!)
        : -1
    if (currentIndex === -1) {
      return
    }
    const row = rows[currentIndex]
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[Math.min(items.length - 1, currentIndex + 1)]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      items[Math.max(0, currentIndex - 1)]?.focus()
    } else if (event.key === 'ArrowRight' && row?.expandable && !row.expandable.expanded) {
      event.preventDefault()
      row.expandable.onToggle()
    } else if (event.key === 'ArrowLeft' && row?.expandable && row.expandable.expanded) {
      event.preventDefault()
      row.expandable.onToggle()
    }
  }

  return (
    <div
      ref={treeRef}
      role="tree"
      className={cn(
        'scrollbar-sleek worktree-sidebar-scrollbar space-y-0.5 overflow-y-auto',
        fill ? 'min-h-0 flex-1' : 'max-h-[34vh]'
      )}
      onKeyDown={handleTreeKeyDown}
    >
      {rows.map((row, index) => (
        <WorkspaceObjectTreeRow
          key={row.id}
          row={row}
          defaultTabStop={index === 0 && !rows.some((item) => item.selected)}
        />
      ))}
    </div>
  )
}
