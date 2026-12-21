import { useId } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  GitBranch,
  LayoutGrid,
  Route,
  Search,
  X
} from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import { Badge } from '../../ui/badge'
import { Button } from '../../ui/button'
import { ToggleGroup, ToggleGroupItem } from '../../ui/toggle-group'
import { Input } from '../../ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select'
import type {
  WorldExplorerAction,
  WorldExplorerState,
  WorldTimeSlice
} from './world-explorer-state'

export function WorldToolbar({
  actions,
  state,
  entityOptions,
  viewMode,
  onChangeViewMode,
  dispatch,
  totalEntities,
  collapsed,
  showPendingIndicator,
  errorMessage,
  onRetry
}: {
  actions?: React.ReactNode
  state: WorldExplorerState
  entityOptions: readonly { id: string; label: string }[]
  viewMode: 'graph' | 'list'
  onChangeViewMode: (next: 'graph' | 'list') => void
  dispatch: (action: WorldExplorerAction) => void
  totalEntities: number
  collapsed: boolean
  showPendingIndicator: boolean
  errorMessage: string | null
  onRetry: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const datalistId = useId()
  const focused = state.focusEntity
  const focusLabel =
    focused &&
    (entityOptions.find((item) => item.id === focused.id)?.label ??
      (focused.id === focused.label
        ? t('investment.worldCanvas.kindEntity', 'Entity')
        : focused.label))
  const pathFromRef = useId()
  const pathToRef = useId()

  const submitPaths = (form: HTMLFormElement) => {
    const fromInput = form.querySelector<HTMLInputElement>(`#${CSS.escape(pathFromRef)}`)
    const toInput = form.querySelector<HTMLInputElement>(`#${CSS.escape(pathToRef)}`)
    const from = fromInput?.value.trim() ?? ''
    const to = toInput?.value.trim() ?? ''
    if (from && to) {
      dispatch({ type: 'runPathQuery', from, to })
    }
  }

  return (
    <div className="scrollbar-sleek max-h-[50%] shrink-0 space-y-2 overflow-auto px-3 pt-3 pb-1 @max-[50rem]:px-2 @max-[50rem]:pt-2">
      {state.community || state.focusEntity ? (
        <div
          aria-label={t('investment.worldCanvas.breadcrumbLabel', 'Graph navigation')}
          className="flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
        >
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() =>
              dispatch(state.community ? { type: 'exitCommunity' } : { type: 'clearFocusEntity' })
            }
          >
            <ArrowLeft className="size-3.5" />
            {t('investment.worldCanvas.allWorld', 'All World')}
          </Button>
          {state.community ? (
            <>
              <ChevronRight className="size-3.5 text-muted-foreground" />
              <span className="font-medium text-foreground">{state.community.label}</span>
              <Badge variant="compactMuted">
                {t('investment.worldCanvas.clusterDetailBadge', 'Cluster')}
              </Badge>
            </>
          ) : null}
          {state.focusEntity ? (
            <>
              <ChevronRight className="size-3.5 text-muted-foreground" />
              <span className="min-w-0 font-medium text-foreground break-all">{focusLabel}</span>
            </>
          ) : null}
          <span className="ml-auto text-2xs text-muted-foreground">
            {t('investment.worldCanvas.escHint', 'Esc to return')}
          </span>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-center gap-1 rounded-xl border bg-card/95 p-1 text-card-foreground shadow-xs">
        <div className="relative min-w-[min(100%,13rem)] flex-1 @max-[54rem]:basis-full rounded-md focus-within:ring-2 focus-within:ring-ring/50">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            density="compact"
            surface="embedded"
            variant="sidebarSearch"
            inset="leadingIcon"
            adornment={state.searchText ? 'clearButton' : 'none'}
            value={state.searchText}
            aria-label={t(
              'investment.worldCanvas.searchPlaceholder',
              'Search companies, metrics, or citations…'
            )}
            placeholder={t(
              'investment.worldCanvas.searchPlaceholder',
              'Search companies, metrics, or citations…'
            )}
            onChange={(event) => dispatch({ type: 'setSearchText', text: event.target.value })}
            onKeyDown={(event) => {
              if (!isImeOwnedKeyboardEvent(event) && event.key === 'Escape' && state.searchText) {
                event.preventDefault()
                dispatch({ type: 'setSearchText', text: '' })
              }
            }}
          />
          {state.searchText ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={t('investment.worldCanvas.clearSearch', 'Clear search')}
              className="absolute top-1/2 right-1 -translate-y-1/2"
              onClick={() => dispatch({ type: 'setSearchText', text: '' })}
            >
              <X className="size-3" />
            </Button>
          ) : null}
        </div>

        {state.searchText.trim() ? (
          <div
            role="group"
            aria-label={t('investment.worldCanvas.searchModeLabel', 'Search scope')}
            className="inline-flex rounded-md border border-border bg-muted/40 p-0.5"
          >
            <button
              type="button"
              aria-pressed={state.searchMode === 'ppr'}
              onClick={() => dispatch({ type: 'setSearchMode', mode: 'ppr' })}
              className={
                state.searchMode === 'ppr'
                  ? 'rounded-sm bg-background px-2 py-1 text-2xs font-medium text-foreground shadow-xs'
                  : 'rounded-sm px-2 py-1 text-2xs text-muted-foreground hover:text-foreground'
              }
            >
              {t('investment.worldCanvas.searchModeRelevance', 'Relevance')}
            </button>
            <button
              type="button"
              aria-pressed={state.searchMode === 'neighborhood'}
              onClick={() => dispatch({ type: 'setSearchMode', mode: 'neighborhood' })}
              className={
                state.searchMode === 'neighborhood'
                  ? 'rounded-sm bg-background px-2 py-1 text-2xs font-medium text-foreground shadow-xs'
                  : 'rounded-sm px-2 py-1 text-2xs text-muted-foreground hover:text-foreground'
              }
            >
              {t('investment.worldCanvas.searchModeNeighborhood', 'Neighborhood')}
            </button>
          </div>
        ) : null}

        <Button
          type="button"
          size="toolbar"
          variant={state.pathsOpen ? 'secondary' : 'ghost-muted'}
          aria-pressed={state.pathsOpen}
          onClick={() => dispatch({ type: 'togglePaths' })}
        >
          <Route className="size-3.5" />
          {t('investment.worldCanvas.findPath', 'Find path')}
        </Button>

        <Select
          value={state.timeSlice}
          onValueChange={(value) => {
            if (
              value === 'latest' ||
              value === '7d' ||
              value === '30d' ||
              value === '90d' ||
              value === '1y' ||
              value === 'custom'
            ) {
              const next: WorldTimeSlice = value
              dispatch({ type: 'setTimeSlice', timeSlice: next })
            }
          }}
        >
          <SelectTrigger
            size="xs"
            density="compact"
            aria-label={t('investment.worldCanvas.timeSliceLabel', 'As-of date')}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="latest">
              {t('investment.worldCanvas.asOfLatest', 'Latest')}
            </SelectItem>
            <SelectItem value="7d">{t('investment.worldCanvas.asOf7d', '7 days ago')}</SelectItem>
            <SelectItem value="30d">
              {t('investment.worldCanvas.asOf30d', '30 days ago')}
            </SelectItem>
            <SelectItem value="90d">
              {t('investment.worldCanvas.asOf90d', '90 days ago')}
            </SelectItem>
            <SelectItem value="1y">{t('investment.worldCanvas.asOf1y', '1 year ago')}</SelectItem>
            <SelectItem value="custom">
              {t('investment.worldCanvas.asOfCustom', 'Custom date')}
            </SelectItem>
          </SelectContent>
        </Select>

        {state.timeSlice === 'custom' ? (
          <input
            type="date"
            aria-label={t('investment.worldCanvas.customDateInput', 'Custom as-of date')}
            value={state.customAsOfDate}
            onChange={(event) => dispatch({ type: 'setCustomAsOfDate', date: event.target.value })}
            className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
          />
        ) : null}

        <Button
          type="button"
          size="toolbar"
          variant={state.contestedOnly ? 'secondary' : 'ghost-muted'}
          aria-pressed={state.contestedOnly}
          onClick={() => dispatch({ type: 'toggleContestedOnly' })}
        >
          <AlertTriangle className="size-3.5" />
          {t('investment.worldCanvas.contestedOnly', 'Contested only')}
        </Button>

        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
          <div
            role="group"
            aria-label={t('investment.knowledgeHub.viewMode', 'View layout')}
            className="inline-flex rounded-md bg-muted p-0.5"
          >
            <button
              type="button"
              aria-pressed={viewMode === 'graph'}
              aria-label={t('investment.worldCanvas.graphView', 'Graph view')}
              onClick={() => onChangeViewMode('graph')}
              className={
                viewMode === 'graph'
                  ? 'inline-flex items-center gap-1 rounded-sm bg-background px-2 py-1 text-2xs font-medium text-foreground shadow-xs'
                  : 'inline-flex items-center gap-1 rounded-sm px-2 py-1 text-2xs text-muted-foreground hover:text-foreground'
              }
            >
              <GitBranch className="size-3.5" />
              <span>{t('investment.worldCanvas.graphViewShort', 'Graph')}</span>
            </button>
            <button
              type="button"
              aria-pressed={viewMode === 'list'}
              aria-label={t('investment.worldCanvas.listView', 'List view')}
              onClick={() => onChangeViewMode('list')}
              className={
                viewMode === 'list'
                  ? 'inline-flex items-center gap-1 rounded-sm bg-background px-2 py-1 text-2xs font-medium text-foreground shadow-xs'
                  : 'inline-flex items-center gap-1 rounded-sm px-2 py-1 text-2xs text-muted-foreground hover:text-foreground'
              }
            >
              <LayoutGrid className="size-3.5" />
              <span>{t('investment.worldCanvas.listViewShort', 'List')}</span>
            </button>
          </div>
          {actions}
        </div>
      </div>

      {state.pathsOpen ? (
        <form
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card p-2.5 text-xs"
          onSubmit={(event) => {
            event.preventDefault()
            submitPaths(event.currentTarget)
          }}
        >
          <datalist id={datalistId}>
            {entityOptions.map((option) => (
              <option key={option.id} value={option.label} />
            ))}
          </datalist>
          <div className="min-w-[min(100%,10rem)] flex-1">
            <Input
              id={pathFromRef}
              density="compact"
              list={datalistId}
              required
              defaultValue={state.activePath?.from ?? ''}
              aria-label={t('investment.worldCanvas.pathFrom', 'Start entity')}
              placeholder={t('investment.worldCanvas.pathFrom', 'Start entity')}
            />
          </div>
          <span className="text-muted-foreground">→</span>
          <div className="min-w-[min(100%,10rem)] flex-1">
            <Input
              id={pathToRef}
              density="compact"
              list={datalistId}
              required
              defaultValue={state.activePath?.to ?? ''}
              aria-label={t('investment.worldCanvas.pathTo', 'Target entity')}
              placeholder={t('investment.worldCanvas.pathTo', 'Target entity')}
            />
          </div>
          <Button type="submit" size="xs" variant="default">
            {t('investment.worldCanvas.tracePath', 'Trace path')}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => dispatch({ type: 'togglePaths', open: false })}
          >
            {t('investment.close', 'Close')}
          </Button>
        </form>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 px-1.5 text-2xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-2">
          <span>
            {t('investment.worldCanvas.entityTotal', 'Entities in World · {{count}}', {
              count: totalEntities
            })}
          </span>
          {!state.community && !state.focusEntity && !state.activePath && (
            <ToggleGroup
              type="single"
              variant="segmented-pill"
              size="xs"
              aria-label={t('investment.worldCanvas.grouping', 'Node grouping')}
              value={state.grouping ?? (collapsed ? 'grouped' : 'all')}
              onValueChange={(grouping) => {
                if (grouping === 'all' || grouping === 'grouped') {
                  dispatch({ type: 'setGrouping', grouping })
                }
              }}
            >
              <ToggleGroupItem value="all">
                {t('investment.worldCanvas.allNodes', 'All nodes')}
              </ToggleGroupItem>
              <ToggleGroupItem value="grouped">
                {t('investment.worldCanvas.grouped', 'Grouped')}
              </ToggleGroupItem>
            </ToggleGroup>
          )}
          {showPendingIndicator ? (
            <span role="status">{t('investment.worldCanvas.updating', 'Updating graph…')}</span>
          ) : null}
        </div>
        {errorMessage ? (
          <div role="alert" className="flex items-center gap-2 text-destructive">
            <span>{errorMessage}</span>
            <Button type="button" size="xs" variant="outline" onClick={onRetry}>
              {t('investment.worldCanvas.retry', 'Retry')}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
