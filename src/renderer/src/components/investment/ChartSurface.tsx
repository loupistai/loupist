import { useChartSelection } from './use-chart-selection'
import { useTranslate } from '@/i18n/use-translate'
import { lazy, Suspense, useCallback, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useLatestHandler } from '@/lib/use-latest-handler'
import { resolveMaximizedPane } from './chart-pane-sync'
import type { Timeframe } from '../../../../shared/rpc-contract/chart-params'
import type { ChartCanvasControls } from './ChartCanvas'
import { formatChartTime } from './chart-headline-format'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { ChartTools } from './ChartTools'
import { ChartToolbar } from './ChartToolbar'
import { ChartStudyLegends } from './ChartStudyLegends'
import { ChartDataWindow } from './ChartDataWindow'
import type { PaneBounds } from './chart-viewport'
import { ChartHeader } from './ChartTitle'
import { useChartImport } from './ChartImport'
import type { InvestmentModel } from './investment-context'
import { useStudyPanels } from './use-study-panels'
import { useChart } from './use-chart'
import { ChartHints, ChartTable, Legend } from './ChartPrices'
import { ChartEmptyState } from './ChartEmptyState'
import { ChartStatusFooter } from './ChartStatusFooter'
import { ChartCitation } from './ChartCitation'
import { Badge } from '../ui/badge'
import { useChartInteractions } from './use-chart-interactions'
import { defaultChartRef, isEmptyChartObjectId } from './workspace-object-ref'

const Canvas = lazy(() => import('./ChartCanvas'))
export function ChartSurface({
  model,
  symbol,
  revision,
  openCsvOnMount = false
}: {
  model: InvestmentModel
  symbol: string
  revision?: string
  openCsvOnMount?: boolean
}) {
  const t = useTranslate()
  const { workspace, host } = model.scope
  const api = host === 'local' ? window.api?.assets : undefined
  const pinned = openCsvOnMount ? undefined : revision
  const [paneTf, setPaneTf] = useState<Timeframe | undefined>(undefined)
  const canvasControls = useRef<ChartCanvasControls | null>(null)
  const { state, program, deleted, stale, retry, error, setError, selector, run } = useChart(
    api,
    workspace,
    symbol,
    pinned,
    paneTf
  )
  const { load, confirmation } = useChartImport(model, api, selector, setError)
  const [table, setTable] = useState(false)
  const [dataWindow, setDataWindow] = useState(false)
  const [panes, setPanes] = useState<Record<string, PaneBounds>>({})
  const [dismissed, setDismissed] = useState('')
  const snapshot = state?.selection?.id === dismissed ? undefined : state?.selection
  const view = pinned && snapshot ? snapshot : state
  const {
    data: fullView,
    openPicker,
    edit,
    editScript,
    dialogs,
    editor,
    coverage,
    readout
  } = useStudyPanels({
    model,
    symbol,
    pinned,
    view,
    state,
    run
  })
  const tools = useChartInteractions(fullView, coverage.candles, !!pinned, run, setError)
  const {
    layout,
    changeLayout,
    scaleFallback,
    tool,
    setTool,
    magnet,
    setMagnet,
    note,
    setNote,
    visible: data,
    agents,
    setAgents,
    drawing,
    hovered,
    gestures
  } = tools
  const send = useLatestHandler(run)
  const inspect = useCallback(() => setDataWindow(true), [])
  const { select, cite, key, switchTimeframe } = useChartSelection(
    data,
    !!pinned,
    table,
    readout,
    run,
    setError,
    tools,
    openPicker,
    setPaneTf
  )
  if (!api) {
    return (
      <p className="p-4">
        {t('investment.chart.local', 'Charts require a local project or folder workspace.')}
      </p>
    )
  }
  if (isEmptyChartObjectId(symbol)) {
    return (
      <>
        <ChartEmptyState
          model={model}
          openCsvOnMount={openCsvOnMount}
          error={error}
          onSelectFile={(file) => void load(file)}
        />
        {confirmation}
      </>
    )
  }
  if (deleted) {
    return (
      <div className="space-y-2 p-4">
        <p>{t('investment.chart.deleted', 'This chart was deleted.')}</p>
        <Button variant="outline" size="sm" onClick={() => model.openObject(defaultChartRef(t))}>
          {t('investment.tree.charts', 'Charts')}
        </Button>
      </div>
    )
  }
  if (!state || !data || !fullView) {
    return (
      <div className="space-y-2 p-4">
        <p>{error || t('investment.chart.loading', 'Loading chart…')}</p>
        {stale && (
          <Button variant="outline" size="sm" onClick={retry}>
            {t('common.retry', 'Retry')}
          </Button>
        )}
        {pinned && error && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => model.openObject({ kind: 'chart', objectId: symbol })}
          >
            {t('investment.chart.openLatest', 'Open latest chart')}
          </Button>
        )}
      </div>
    )
  }
  const { tf, bars, drawings, revision: dataRevision } = data
  const layoutRevision = data.layoutRevision
  const maximized = resolveMaximizedPane(data, layout.maximized, layout.leftAxis, coverage)
  const selected = snapshot?.tf === tf ? snapshot : undefined
  return (
    <div
      className="flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-1 focus-visible:ring-ring"
      tabIndex={0}
      data-chart-surface=""
      aria-label={t('investment.chart.keys', 'Chart. Shift and arrow keys select bars.')}
      onKeyDown={key}
      onKeyDownCapture={(e) => {
        if (e.key === 'Backspace' || e.key === 'Delete') {
          key(e)
        }
      }}
      onPointerDownCapture={(e) => {
        if (
          e.target instanceof Element &&
          e.currentTarget.contains(e.target) &&
          !e.target.closest('input, button, [data-chart-script-editor]')
        ) {
          e.currentTarget.focus({ preventScroll: true })
        }
      }}
    >
      <ChartHeader
        model={model}
        data={data}
        state={state}
        program={program}
        pinned={!!pinned}
        run={run}
        load={load}
        openCsvOnMount={openCsvOnMount}
      />
      {confirmation}
      <ChartToolbar
        model={model}
        program={program}
        data={fullView}
        coverage={coverage}
        pinned={!!pinned}
        series={layout.series}
        scale={layout.scale}
        setScale={(scale) => changeLayout({ scale })}
        table={table}
        agents={agents}
        setAgents={setAgents}
        dataWindow={dataWindow && !table}
        openPicker={openPicker}
        toggleData={() => {
          readout.hover(-1)
          setDataWindow(!dataWindow)
        }}
        setView={(view) => {
          setTool('pan')
          readout.hover(-1)
          if (view === 'prices') {
            setTable(!table)
          } else {
            setTable(false)
            changeLayout({ series: view })
          }
        }}
        setTimeframe={switchTimeframe}
      />
      {dialogs}
      {tool === 'text' && (
        <Input
          className="mx-2 mt-1 h-7 w-40"
          aria-label={t('investment.chart.callout', 'Callout text')}
          placeholder={t('investment.chart.callout', 'Callout text')}
          value={note}
          maxLength={120}
          onChange={(e) => setNote(e.target.value)}
        />
      )}
      {error && (
        <p role="alert" className="px-3 text-xs text-destructive">
          {error}
          {stale && (
            <Button variant="outline" size="sm" onClick={retry}>
              {t('common.retry', 'Retry')}
            </Button>
          )}
        </p>
      )}
      <div className="flex flex-wrap items-center">
        {data.synthetic && (
          <Badge variant="compactOutline" className="ml-3">
            {t('investment.chart.syntheticData', 'Synthetic data')}
          </Badge>
        )}
        {!table && layout.series === 'heikin' && (
          <Badge variant="compactOutline" className="ml-3">
            {t('investment.chart.synthetic', 'Heikin Ashi · Synthetic candles, raw OHLC')}
          </Badge>
        )}
        <Legend data={data} readout={readout} />
      </div>
      {!table && <ChartHints scaleFallback={scaleFallback} coverage={coverage} bars={bars} />}
      {!bars.length ? (
        <p className="flex-1 p-4 text-xs text-muted-foreground">
          {t(
            'investment.chart.empty',
            'No prices yet. Ask your agent to load data for this chart.'
          )}
        </p>
      ) : (
        <>
          <div
            style={table ? { display: 'none' } : undefined}
            className="flex min-h-72 min-w-0 flex-1 flex-col has-[aside]:min-h-112 @3xl:flex-row @3xl:has-[aside]:min-h-72"
          >
            <div className="flex min-h-56 min-w-0 flex-1">
              {!pinned && (
                <ChartTools
                  tool={tool}
                  setTool={setTool}
                  run={send}
                  magnet={magnet}
                  setMagnet={setMagnet}
                  layoutRevision={layoutRevision}
                  canUndo={state.canUndo}
                  canRedo={state.canRedo}
                  canClear={data.drawings.some((d) => d.author === 'user')}
                />
              )}
              <Suspense
                fallback={
                  <div className="p-3">{t('investment.chart.loading', 'Loading chart…')}</div>
                }
              >
                <Canvas
                  data={data}
                  coverage={coverage}
                  pinned={!!pinned}
                  layout={layout}
                  gestures={gestures}
                  drawing={drawing}
                  hovered={hovered}
                  magnet={magnet}
                  onPanes={setPanes}
                  panes={panes}
                  edit={edit}
                  onValues={readout.receive}
                  tool={tool}
                  note={note}
                  range={selected ? [selected.from, selected.to] : undefined}
                  controlsRef={canvasControls}
                  onRangeClamped={(clampedTf, startsAt) =>
                    toast.message(
                      t(
                        'investment.chart.rangeClamped',
                        '{{tf}} data starts {{date}} · Showing latest bars',
                        {
                          tf: clampedTf,
                          date: formatChartTime(startsAt, clampedTf, data.sessionTimezone)
                        }
                      )
                    )
                  }
                  hover={(i) => {
                    if (i >= 0 || !dataWindow) {
                      readout.hover(i)
                    }
                  }}
                >
                  <ChartStudyLegends
                    tf={tf}
                    studies={data.studies}
                    totalStudies={fullView.studies.length}
                    layoutRevision={layoutRevision}
                    captured={!!data.studyValues}
                    coverage={coverage}
                    panes={panes}
                    store={readout.store}
                    maximized={maximized}
                    pinned={!!pinned}
                    layout={layout}
                    changeLayout={changeLayout}
                    onError={setError}
                    run={send}
                    edit={edit}
                    editScript={editScript}
                    inspect={inspect}
                    cite={cite}
                  />
                </Canvas>
              </Suspense>
            </div>
            {dataWindow && (
              <ChartDataWindow
                data={data}
                coverage={coverage}
                pinned={!!pinned}
                readout={readout}
                cite={cite}
                close={() => {
                  setDataWindow(false)
                  readout.hover(-1)
                }}
              />
            )}
          </div>
          {table && <ChartTable data={data} choose={pinned ? undefined : select} />}
        </>
      )}
      <ChartStatusFooter
        tool={tool}
        snapshot={!!snapshot}
        barsCount={bars.length}
        events={data.events}
        drawings={drawings}
        revision={dataRevision}
        onRangeJump={table ? undefined : (range) => canvasControls.current?.zoomToRange(range)}
      />
      {editor}
      {snapshot && (
        <ChartCitation
          key={snapshot.id}
          model={model}
          snapshot={snapshot}
          scopeKey={state.scopeKey}
          pinned={!!pinned}
          hide={() => setDismissed(snapshot.id)}
        />
      )}
    </div>
  )
}
