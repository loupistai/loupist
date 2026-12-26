import type { BoundChart, ChartState, ChartView } from '../../../../shared/chart'
import { supportsStudy } from '../../../../shared/chart-compute'
import type { DesktopAssets } from '../../../../shared/desktop-assets'
import type { Timeframe } from '../../../../shared/rpc-contract/chart-params'
import { hasVisiblePlots, studyVisible } from './chart-studies'

export function needsChartRefetch(params: {
  recheckOwner: boolean
  latestCursor: number
  currentCursor: number
  desiredCursor: number
  templates: number
  currentTemplateVersion: number
}) {
  return (
    params.recheckOwner ||
    Math.max(params.latestCursor, params.currentCursor) < params.desiredCursor ||
    params.templates > params.currentTemplateVersion
  )
}

export function readChartSnapshot(
  api: DesktopAssets,
  selector: string,
  symbol: string,
  pinned: string | undefined,
  paneTf: Timeframe | undefined
) {
  return api.chart({
    selector,
    objectId: symbol,
    command: {
      action: 'read-selection',
      revision: pinned,
      ...(!pinned && paneTf ? { tf: paneTf } : {})
    }
  })
}

export function acceptChartCandidate(prev: BoundChart | undefined, next: BoundChart) {
  if (prev && (prev.scopeKey !== next.scopeKey || prev.cursor > next.cursor)) {
    return undefined
  }
  if (prev && (prev.templateVersion ?? 0) > (next.templateVersion ?? 0)) {
    return { ...next, templates: prev.templates, templateVersion: prev.templateVersion }
  }
  return next
}

export function mergePaneTfState(
  incoming: ChartState,
  scopeKey: string,
  prev: BoundChart | undefined,
  desiredTf: Timeframe | undefined
): BoundChart | 'refresh' {
  if (!desiredTf || incoming.tf === desiredTf) {
    return { ...incoming, scopeKey }
  }
  if (
    prev &&
    prev.scopeKey === scopeKey &&
    prev.objectRef.id === incoming.objectRef.id &&
    prev.tf === desiredTf &&
    incoming.revision === prev.revision
  ) {
    return {
      ...incoming,
      tf: prev.tf,
      resolution: prev.resolution,
      source: prev.source,
      synthetic: prev.synthetic,
      events: prev.events,
      previousClose: prev.previousClose,
      studyValues: prev.studyValues,
      studyErrors: prev.studyErrors,
      bars: prev.bars,
      coverage: prev.coverage,
      delta: undefined,
      roll: undefined,
      scopeKey
    }
  }
  return 'refresh'
}

export function subscribeChartPrograms(
  api: DesktopAssets,
  workspace: string,
  selector: string,
  symbol: string,
  pinned: string | undefined,
  getScopeKey: () => string | undefined,
  onProgram: (program: Pick<BoundChart, 'programId' | 'programStatus'> | undefined) => void,
  onRecheck: () => void
) {
  let live = true
  let generation = 0
  const refresh = (expectedScope: string) => {
    if (pinned) {
      return
    }
    const id = ++generation
    void fetchChartProgram(api, selector, symbol, expectedScope).then(
      (linked) => {
        if (live && id === generation && getScopeKey() === expectedScope) {
          onProgram(linked)
        }
      },
      () => {
        if (live && id === generation) {
          onProgram(undefined)
        }
      }
    )
  }
  const off = window.api?.loupist?.subscribe((notice) => {
    if (!pinned && notice.workspace === workspace && notice.domain === 'programs') {
      const scope = getScopeKey()
      if (scope) {
        refresh(scope)
      } else {
        onRecheck()
      }
    }
  })
  return {
    refresh,
    stop: () => {
      live = false
      off?.()
    }
  }
}

function fetchChartProgram(
  api: DesktopAssets,
  selector: string,
  symbol: string,
  expectedScope: string
) {
  return api
    .chart({ selector, objectId: symbol, expectedScope, command: { action: 'list' } })
    .then((result) => {
      const row = result.summaries?.find((entry) => entry.id === symbol)
      return { programId: row?.programId, programStatus: row?.programStatus }
    })
}

export function syncChartTemplates(
  api: DesktopAssets,
  selector: string,
  symbol: string,
  expectedScope: string,
  onTemplates: (
    scopeKey: string,
    templates: NonNullable<BoundChart['templates']>,
    templateVersion: number | undefined
  ) => void,
  onError: () => void
) {
  void api
    .chart({
      selector,
      objectId: symbol,
      expectedScope,
      command: { action: 'template-list' }
    })
    .then((result) => {
      if (result.templates) {
        onTemplates(result.scopeKey, result.templates, result.templateVersion)
      }
    })
    .catch(onError)
}

export function resolveMaximizedPane(
  data: ChartView,
  zoom: string | undefined,
  leftAxis: string | undefined,
  coverage: { candles: boolean; volume: boolean }
) {
  if (!zoom) {
    return undefined
  }
  if (zoom === 'candle_pane') {
    return zoom
  }
  if (zoom === leftAxis) {
    return undefined
  }
  return data.studies.some(
    (s) =>
      s.paneId === zoom &&
      studyVisible(s, data.tf) &&
      supportsStudy(s, coverage) &&
      hasVisiblePlots(s)
  )
    ? zoom
    : undefined
}
