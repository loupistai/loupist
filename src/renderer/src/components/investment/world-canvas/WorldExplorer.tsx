import { WorldPartial } from './WorldPartial'
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef } from 'react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import type { WorldPage } from '../../../../../shared/loupist/world-query'
import { Button } from '../../ui/button'
import type { InvestmentModel } from '../investment-context'
import { workspaceKey } from '../investment-state'
import { useWorldExplorerQueries } from './use-world-explorer-queries'
import { sanitizeWorldLabel } from './world-authority'
import { WorldCanvas } from './WorldCanvas'
import { WorldSetup } from '../WorldSetup'
import { WorldEmptyState } from './WorldEmptyState'
import {
  hasActiveWorldFilters,
  INITIAL_WORLD_EXPLORER_STATE,
  worldExplorerReducer,
  type WorldExplorerAction,
  type WorldExplorerState
} from './world-explorer-state'
import { buildWorldInspectorModel } from './world-inspector-model'
import { publishWorldInspectorSnapshot } from './world-inspector-sync'
import { WorldInspectorPanel, type LensComparisonSeed } from './WorldInspectorPanel'
import { WorldListView } from './WorldListView'
import { WorldToolbar } from './WorldToolbar'

const EMPTY_WORLD_PAGE: WorldPage = {
  generation: 0,
  entityCount: 0,
  cursor: null,
  truncated: false,
  collapsed: false,
  restrictedRefs: [],
  hits: [],
  nodes: [],
  edges: [],
  sharedNeighbors: [],
  sharedRelations: [],
  alignedMetrics: []
}

export function WorldExplorer({
  model,
  actions,
  viewMode,
  onChangeViewMode,
  showDates,
  showRevisions,
  controlledState,
  onDispatch,
  onCompareInLens
}: {
  model: InvestmentModel
  actions?: React.ReactNode
  viewMode: 'graph' | 'list'
  onChangeViewMode: (next: 'graph' | 'list') => void
  showDates: boolean
  showRevisions: boolean
  controlledState?: WorldExplorerState
  onDispatch?: (action: WorldExplorerAction) => void
  onCompareInLens: (seed: LensComparisonSeed) => void
}): React.JSX.Element {
  const t = useTranslate()
  const locale = useIntlLocale()
  const [internalState, internalDispatch] = useReducer(
    worldExplorerReducer,
    INITIAL_WORLD_EXPLORER_STATE
  )
  const state = controlledState ?? internalState
  const dispatch = onDispatch ?? internalDispatch
  const scopeKey = workspaceKey(model.scope)

  const queries = useWorldExplorerQueries({
    workspace: model.scope.workspace,
    host: model.scope.host,
    state,
    t
  })

  const displayLabels = useMemo(() => {
    const map = new Map<string, string>()
    if (!queries.displayPage) {
      return map
    }
    const combinedHits = [...queries.displayPage.hits, ...queries.detailHits]
    for (const node of queries.displayPage.nodes) {
      map.set(
        node.id,
        sanitizeWorldLabel(node.label, node.id, combinedHits, model.assets, locale, t)
      )
    }
    return map
  }, [locale, model.assets, queries.detailHits, queries.displayPage, t])

  const inspectorModel = useMemo(
    () =>
      buildWorldInspectorModel({
        selection: state.selection,
        page: queries.displayPage,
        detailHits: queries.detailHits,
        displayLabels,
        watchedAssets: model.assets,
        locale,
        t
      }),
    [
      displayLabels,
      locale,
      model.assets,
      queries.detailHits,
      queries.displayPage,
      state.selection,
      t
    ]
  )

  useEffect(() => {
    publishWorldInspectorSnapshot(
      scopeKey,
      inspectorModel
        ? {
            title: inspectorModel.title,
            kind: inspectorModel.kind,
            highestRank: inspectorModel.highestRank,
            contestedCount: inspectorModel.contestedCount,
            evidenceCount: inspectorModel.evidenceCount,
            hasCustomConnector: inspectorModel.taint.hasCustomConnector
          }
        : null
    )
    return () => publishWorldInspectorSnapshot(scopeKey, null)
  }, [inspectorModel, scopeKey])

  useEffect(() => {
    if (state.selection && queries.displayPage && !inspectorModel) {
      dispatch({ type: 'selectItem', selection: null })
    }
  }, [state.selection, queries.displayPage, inspectorModel, dispatch])

  const surfaceRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const inspectorId = inspectorModel?.id
  useLayoutEffect(() => {
    const surface = surfaceRef.current
    const container = surface?.parentElement
    const close = closeRef.current
    const panel = close?.closest('[data-world-inspector]')
    if (!surface || !container || !close || !panel || !inspectorId) {
      return
    }
    const doc = surface.ownerDocument
    let opener: HTMLElement | undefined
    const syncOverlay = () => {
      // Follow the panel's container query, including resizes of a split workspace.
      const overlay = getComputedStyle(panel).position === 'absolute'
      const active = doc.activeElement
      if (overlay && !surface.inert && active instanceof HTMLElement && surface.contains(active)) {
        opener = active
        close.focus({ preventScroll: true })
      }
      surface.inert = overlay
    }
    syncOverlay()
    const observer = new ResizeObserver(syncOverlay)
    observer.observe(container)
    return () => {
      observer.disconnect()
      surface.inert = false
      if (panel.contains(doc.activeElement) || doc.activeElement === doc.body) {
        opener?.focus({ preventScroll: true })
      }
    }
  }, [inspectorId, scopeKey])

  const entityOptions = useMemo(() => {
    if (!queries.displayPage) {
      return []
    }
    return queries.displayPage.nodes
      .filter((node) => node.kind === 'entity')
      .map((node) => ({ id: node.id, label: displayLabels.get(node.id) ?? node.label }))
  }, [displayLabels, queries.displayPage])

  if (queries.initialLoading) {
    return (
      <div
        data-world-skeleton="true"
        aria-busy="true"
        aria-label={t('investment.worldCanvas.loadingWorld', 'Loading World graph…')}
        className="flex-1 animate-pulse bg-muted/40 motion-reduce:animate-none"
      />
    )
  }

  const utilities = actions && (
    <div className="flex flex-wrap items-center justify-end gap-1 p-3">{actions}</div>
  )
  if (!queries.apiAvailable || queries.failure) {
    return (
      <>
        {utilities}
        <section className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <WorldSetup
            key={scopeKey}
            workspace={model.scope.workspace}
            state={model.scope.host !== 'local' ? 'remote' : (queries.failure ?? 'unavailable')}
            retry={queries.refresh}
          />
        </section>
      </>
    )
  }
  const isTrulyEmpty =
    !queries.errorMessage &&
    queries.rawPage !== null &&
    queries.rawPage.entityCount === 0 &&
    queries.rawPage.nodes.length === 0 &&
    !hasActiveWorldFilters(queries.effectiveState)

  if (isTrulyEmpty) {
    return (
      <>
        {utilities}
        <WorldEmptyState model={model} />
      </>
    )
  }

  const resolvedPage = queries.displayPage ?? EMPTY_WORLD_PAGE
  // Keep the keyboard target mounted during drill-down, with no prior cut visible.
  const pending = !queries.rawPage && !queries.errorMessage
  const { queryRequest } = queries
  const noPath =
    queryRequest.mode === 'paths' && queries.rawPage?.edges.length === 0
      ? t(
          'investment.worldCanvas.noDirectedPath',
          'No directed path from {{from}} to {{to}} within 4 connections.',
          { from: queryRequest.from, to: queryRequest.to }
        )
      : null
  const nextPage =
    resolvedPage.cursor !== null ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={queries.loadingMore}
        onClick={queries.handleLoadMore}
      >
        {queries.loadingMore
          ? t('investment.worldCanvas.loadingMore', 'Loading…')
          : t('investment.worldCanvas.loadMore', 'Load next page')}
      </Button>
    ) : null

  return (
    <section
      data-world-explorer="true"
      className="@container/world relative isolate flex min-h-0 min-w-0 flex-1 overflow-hidden"
      onKeyDown={(event) => {
        if (event.defaultPrevented || isImeOwnedKeyboardEvent(event)) {
          return
        }
        if (event.key === 'Escape' && state.selection) {
          event.preventDefault()
          dispatch({ type: 'selectItem', selection: null })
        } else if (event.key === 'Escape' && (state.community || state.focusEntity)) {
          event.preventDefault()
          dispatch(state.community ? { type: 'exitCommunity' } : { type: 'clearFocusEntity' })
        }
      }}
    >
      <div
        ref={surfaceRef}
        className="@container flex min-h-0 min-w-0 flex-1 flex-col bg-background"
        style={
          viewMode === 'graph'
            ? {
                backgroundImage: 'radial-gradient(circle, var(--border) 0.8px, transparent 1px)',
                backgroundSize: '24px 24px'
              }
            : undefined
        }
      >
        <WorldToolbar
          actions={actions}
          state={state}
          entityOptions={entityOptions}
          viewMode={viewMode}
          onChangeViewMode={onChangeViewMode}
          dispatch={dispatch}
          totalEntities={resolvedPage.entityCount}
          collapsed={resolvedPage.collapsed}
          showPendingIndicator={queries.showPendingIndicator}
          errorMessage={queries.errorMessage}
          onRetry={queries.refresh}
        />
        <WorldPartial resolvedPage={resolvedPage} refresh={queries.refresh} />
        {noPath && resolvedPage.nodes.length > 0 && (
          <p
            role="status"
            className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground break-words"
          >
            {noPath}
          </p>
        )}

        <div className="min-h-0 min-w-0 flex-1">
          {resolvedPage.nodes.length === 0 && !queries.errorMessage && !pending ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-xs">
              <p role="status" className="max-w-full font-medium text-foreground break-words">
                {noPath ??
                  t(
                    'investment.worldCanvas.noFilterMatches',
                    'No matching entities or connections'
                  )}
              </p>
              {nextPage}
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => dispatch({ type: 'resetFilters' })}
              >
                {t('investment.worldCanvas.resetFilters', 'Reset filters')}
              </Button>
            </div>
          ) : viewMode === 'graph' ? (
            <WorldCanvas
              page={resolvedPage}
              mode={queries.queryRequest.mode}
              view={JSON.stringify([
                scopeKey,
                queries.queryRequest,
                state.contestedOnly,
                resolvedPage.collapsed
              ])}
              displayLabels={displayLabels}
              selection={state.selection}
              hasCommunity={Boolean(state.community)}
              onSelect={(next) => dispatch({ type: 'selectItem', selection: next })}
              onDrillDownCommunity={(node) =>
                dispatch({
                  type: 'drillDownCommunity',
                  communityId: node.communityId,
                  label: displayLabels.get(node.id) ?? node.label
                })
              }
              onFocusEntity={(node) =>
                dispatch({
                  type: 'focusEntity',
                  id: node.id,
                  label: displayLabels.get(node.id) ?? node.label
                })
              }
              onExitCommunity={() => dispatch({ type: 'exitCommunity' })}
              onLoadMore={queries.handleLoadMore}
              loadingMore={queries.loadingMore}
            />
          ) : (
            <WorldListView
              page={resolvedPage}
              nextPage={nextPage}
              displayLabels={displayLabels}
              selection={state.selection}
              onSelect={(next) => dispatch({ type: 'selectItem', selection: next })}
              onDrillDownCommunity={(node) =>
                dispatch({
                  type: 'drillDownCommunity',
                  communityId: node.communityId,
                  label: displayLabels.get(node.id) ?? node.label
                })
              }
            />
          )}
        </div>
      </div>
      {inspectorModel && (
        <button
          tabIndex={-1}
          type="button"
          aria-label={t('investment.close', 'Close')}
          className="absolute inset-0 bg-background/50 @min-[50rem]/world:hidden"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => dispatch({ type: 'selectItem', selection: null })}
        />
      )}
      <WorldInspectorPanel
        key={scopeKey}
        closeRef={closeRef}
        model={model}
        page={resolvedPage}
        labels={displayLabels}
        viewModel={inspectorModel}
        onSelect={(selection) => dispatch({ type: 'selectItem', selection })}
        onFocusEntity={(id, label) => dispatch({ type: 'focusEntity', id, label })}
        display={{ showDates, showRevisions }}
        detailLoading={queries.detailLoading}
        loadMoreDetails={queries.loadMoreDetails}
        onClearSelection={() => dispatch({ type: 'selectItem', selection: null })}
        onDrillDownCommunity={(communityId, label) =>
          dispatch({ type: 'drillDownCommunity', communityId, label })
        }
        onCompareInLens={onCompareInLens}
        onRefresh={queries.refreshAfterEdit}
      />
    </section>
  )
}
