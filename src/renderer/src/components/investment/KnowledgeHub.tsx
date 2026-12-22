import { toast } from 'sonner'
import { useEffect, useLayoutEffect, useReducer, useState } from 'react'
import { Settings2 } from 'lucide-react'
import { BotRuleButton } from './BotRuleButton'
import { useTranslate } from '@/i18n/use-translate'

import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import type { InvestmentModel } from './investment-context'
import { viewLabels } from './investment-labels'
import type { KnowledgeView } from './investment-state'
import {
  DEFAULT_KNOWLEDGE_PREFS,
  KNOWLEDGE_PREFS_KEY,
  useInvestmentViewPrefs
} from './investment-view-prefs'
import { KnowledgeRequests } from './WorkspaceData'

import { ChatKnowledgeSettingsControl } from './ChatKnowledgeSettingsControl'
import { WorldQueue } from './world-processor/WorldQueue'
import { WorldProcessingSettingsControl } from './world-processor/WorldProcessingSettingsControl'
import { WorldExplorer } from './world-canvas/WorldExplorer'
import {
  INITIAL_WORLD_EXPLORER_STATE,
  worldExplorerReducer
} from './world-canvas/world-explorer-state'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import { SourceWorkspace } from './SourceLink'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { knowledgeNavigation, rememberKnowledgeTab } from './knowledge-tab'
import { onWorkspaceObjectReopen } from './workspace-object-opener'
import { LensWikiWorkspace } from './LensWikiWorkspace'
import { LensExchange } from './LensExchange'
import { useLensCall } from './lens-api'

export function KnowledgeHub({
  model,
  initialTab = 'world',
  initialEntityId,
  initialPageId,
  initialGraph = false
}: {
  model: InvestmentModel
  initialTab?: KnowledgeView
  initialPageId?: string
  initialEntityId?: string
  initialGraph?: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const labels = viewLabels(t)
  const tab = initialTab
  const { scope, tabId } = model
  const [saved] = useState(() => (tabId ? knowledgeNavigation(scope, tabId) : undefined))
  const [lensSeed, setLensSeed] = useState(saved?.seed ?? null)
  const [prefs, setPrefs] = useInvestmentViewPrefs(KNOWLEDGE_PREFS_KEY, DEFAULT_KNOWLEDGE_PREFS)
  const [reopened, reopen] = useReducer((n) => n + 1, 0)
  // The first saved fact moves these controls from the empty state into the graph toolbar.
  const [queueOpen, setQueueOpen] = useState(false)
  const [forceGraph, setForceGraph] = useState(saved?.forceGraph ?? initialGraph)
  const [worldState, dispatchWorld] = useReducer(
    worldExplorerReducer,
    saved?.world ?? INITIAL_WORLD_EXPLORER_STATE,
    (state) =>
      !saved?.world && initialEntityId
        ? worldExplorerReducer(state, {
            type: 'focusEntity',
            id: initialEntityId,
            label: initialEntityId
          })
        : state
  )

  useEffect(() => {
    if (model.scope.host !== 'local') {
      return
    }
    return window.api?.loupist?.subscribe((notice) => {
      if (notice.workspace === model.scope.workspace && notice.revoked) {
        setLensSeed(null)
        setQueueOpen(false)
        dispatchWorld({ type: 'resetFilters' })
      }
      if (notice.workspace === model.scope.workspace && notice.lensAlert) {
        toast.warning(t('investment.wiki.alert', 'A Lens check needs attention.'), {
          id: `lens-${notice.workspace}`,
          action: { label: labels.lens, onClick: () => model.open('lens', labels.lens) }
        })
      }
    })
  }, [model, labels.lens, t])
  useEffect(() => {
    if (!tabId) {
      return undefined
    }
    if (tab === 'lens') {
      return onWorkspaceObjectReopen(tabId, () => {
        queueMicrotask(() => {
          setLensSeed(knowledgeNavigation(scope, tabId)?.seed ?? null)
          reopen()
        })
      })
    }
    if (tab === 'world') {
      return onWorkspaceObjectReopen(tabId, () => {
        dispatchWorld({ type: 'resetFilters' })
        if (initialEntityId) {
          dispatchWorld({ type: 'focusEntity', id: initialEntityId, label: initialEntityId })
        }
        setForceGraph(true)
      })
    }
    return undefined
  }, [tab, tabId, scope, initialEntityId])
  useLayoutEffect(() => {
    if (tab === 'world' && tabId) {
      rememberKnowledgeTab(scope, tabId, { world: worldState, forceGraph })
    }
  }, [tab, scope, tabId, worldState, forceGraph])
  const request = useLensCall(model.scope.workspace)
  const settings = t('investment.knowledgeHub.settings', 'Knowledge settings')
  const actions = (
    <div className="flex items-center gap-1">
      {tab === 'world' && model.scope.host === 'local' && (
        <>
          {scope.kind === 'project' && (
            <BotRuleButton
              compact
              workspace={scope.workspace}
              source={{ kind: 'world', target: '*' }}
              label={labels.world}
            />
          )}
          <WorldQueue
            workspace={model.scope.workspace}
            open={queueOpen}
            onOpenChange={setQueueOpen}
          />
          <LensExchange workspace={model.scope.workspace} domain="world" request={request} />
        </>
      )}
      <Popover>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button type="button" size="icon-xs" variant="ghost" aria-label={settings}>
                <Settings2 className="size-3.5" />
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {settings}
          </TooltipContent>
        </Tooltip>
        <PopoverContent
          tone="panel"
          align="end"
          className="w-80"
          onInteractOutside={(event) => {
            const target = event.target
            if (target instanceof Element && target.closest('[data-slot="popover-content"]')) {
              event.preventDefault()
            }
          }}
        >
          <div className="scrollbar-sleek max-h-[var(--radix-popover-content-available-height)] space-y-3 overflow-y-auto p-3 text-xs">
            {model.scope.host === 'local' ? (
              <div className="space-y-3">
                {tab === 'world' && (
                  <WorldProcessingSettingsControl
                    key={model.scope.workspace}
                    workspace={model.scope.workspace}
                  />
                )}
                <ChatKnowledgeSettingsControl workspace={model.scope.workspace} />
              </div>
            ) : null}
            {tab === 'world' && (
              <div className="space-y-1.5 border-t border-border pt-3">
                <p className="text-2xs font-medium text-muted-foreground">
                  {t('investment.viewOptions', 'View options')}
                </p>
                <label className="flex cursor-pointer items-center gap-2 py-0.5">
                  <Checkbox
                    checked={prefs.showDates}
                    onCheckedChange={(checked) => setPrefs({ showDates: checked === true })}
                  />
                  <span>{t('investment.knowledgeHub.showDates', 'Show event dates')}</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2 py-0.5">
                  <Checkbox
                    checked={prefs.showRevisions}
                    onCheckedChange={(checked) => setPrefs({ showRevisions: checked === true })}
                  />
                  <span>{t('investment.knowledgeHub.showRevisions', 'Show revisions')}</span>
                </label>
              </div>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )

  return (
    <SourceWorkspace.Provider value={model.scope.workspace}>
      <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
        {tab === 'world' && model.scope.host === 'local' ? (
          <div className="scrollbar-sleek max-h-[40%] shrink-0 overflow-y-auto empty:hidden">
            <KnowledgeRequests key={model.scope.workspace} workspace={model.scope.workspace} />
          </div>
        ) : null}
        {tab === 'world' ? (
          <WorldExplorer
            model={model}
            actions={actions}
            viewMode={forceGraph ? 'graph' : prefs.worldViewMode}
            onChangeViewMode={(next) => {
              setForceGraph(false)
              setPrefs({ worldViewMode: next })
            }}
            showDates={prefs.showDates}
            showRevisions={prefs.showRevisions}
            controlledState={worldState}
            onDispatch={dispatchWorld}
            onCompareInLens={(seed) => {
              const opened = model.openObject({
                kind: 'lens',
                objectId: 'lens',
                viewId: createNonSecureContextUuid(),
                label: labels.lens
              })
              if (opened.status === 'opened' || opened.status === 'reused') {
                rememberKnowledgeTab(scope, opened.tabId, { seed })
              } else {
                toast.error(
                  t('investment.wiki.linkError', 'This link is unavailable in this workspace.')
                )
              }
            }}
          />
        ) : null}

        {tab === 'lens' &&
          (model.scope.host === 'local' ? (
            <LensWikiWorkspace
              key={reopened}
              tools={actions}
              model={model}
              request={request}
              seed={lensSeed}
              initialPageId={initialPageId}
              reopened={reopened > 0}
              clearSeed={() => {
                if (tabId && lensSeed) {
                  rememberKnowledgeTab(scope, tabId, { seed: undefined })
                }
                setLensSeed(null)
              }}
            />
          ) : (
            <p>{t('investment.wiki.local', 'Open this project on its local host to use Lens.')}</p>
          ))}
      </section>
    </SourceWorkspace.Provider>
  )
}
