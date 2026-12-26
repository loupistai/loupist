import {
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
  type RefObject
} from 'react'
import { ArrowRight } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type { ChartCoverage, ChartView } from '../../../../shared/chart'
import { supportsStudy, type StudyInstance } from '../../../../shared/chart-compute'
import type {
  ChartBar,
  ChartLayout,
  Drawing,
  Timeframe
} from '../../../../shared/rpc-contract/chart-params'
import { ChartDrawingToolbar, AgentDetails } from './ChartDrawingToolbar'
import { useInvestmentVisible } from './investment-visibility'
import { ChartSeriesClient } from './chart-series-client'
import { chartMinHeight } from './chart-panes'
import { mountChart } from './chart-engine'
import { studyVisible, hasVisiblePlots } from './chart-studies'
import type { StudyErrors } from './chart-compute.worker'
import { Button } from '../ui/button'
import { ChartStudyClient } from './chart-study-client'
import {
  barChange,
  rangeBounds,
  type ChartRangeId,
  type Tool,
  type Magnet,
  type ChartGestures,
  type ChartViewportAdapter,
  type PaneBounds,
  type StudyValues
} from './chart-viewport'

export type ChartCanvasControls = {
  zoomToRange: (range: ChartRangeId) => void
  scrollToLatest: () => void
}

export default function ChartCanvas({
  data,
  layout,
  magnet,
  drawing,
  gestures,
  hovered,
  tool,
  note,
  range,
  hover,
  pinned,
  onPanes,
  panes,
  edit,
  onValues,
  coverage,
  controlsRef,
  onRangeClamped,
  children
}: {
  data: ChartView
  layout: ChartLayout
  magnet: Magnet
  drawing?: Drawing
  hovered?: Drawing
  gestures: ChartGestures
  tool: Tool
  note: string
  range?: [number, number]
  hover: (i: number) => void
  pinned: boolean
  panes: Record<string, PaneBounds>
  edit: (study: StudyInstance) => void
  onPanes: (panes: Record<string, PaneBounds>) => void
  onValues: (values: StudyValues, errors: StudyErrors) => void
  coverage: ChartCoverage
  controlsRef?: RefObject<ChartCanvasControls | null>
  onRangeClamped?: (tf: Timeframe, startsAt: number) => void
  children?: ReactNode
}) {
  const t = useTranslate()
  const root = useRef<HTMLDivElement>(null)
  const mounted = useRef<{
    viewport: ChartViewportAdapter
    client: ChartStudyClient
    series: ChartSeriesClient
    previous?: ChartView
  } | null>(null)
  const [selection, setSelection] = useState<{
    start: number
    end: number
    revision: number
    layoutRevision: number
  }>()
  const [seriesFailed, setSeriesFailed] = useState(false)
  const [failed, setFailed] = useState(false)
  const [atLatest, setAtLatest] = useState(true)
  const { tf, studies } = data
  const available = useMemo(
    () => studies.filter((s) => supportsStudy(s, coverage)),
    [studies, coverage]
  )
  const visible = useMemo(
    () =>
      available.filter(
        (s) => studyVisible(s, tf) && hasVisiblePlots(s) && (!pinned || !!data.studyValues?.[s.id])
      ),
    [available, tf, pinned, data.studyValues]
  )
  const select = useEffectEvent(gestures.select)
  const hoverAgent = useEffectEvent(gestures.hoverAgent)
  const commit = useEffectEvent(gestures.commit)
  const reset = useEffectEvent(gestures.reset)
  const resize = useEffectEvent(gestures.resize)
  const reportHover = useEffectEvent(hover)
  const reportPanes = useEffectEvent(onPanes)
  const reportValues = useEffectEvent(onValues)
  const reportAtLatest = useEffectEvent((next: boolean) => setAtLatest(next))
  const reportRangeClamped = useEffectEvent((clampedTf: Timeframe, startsAt: number) => {
    onRangeClamped?.(clampedTf, startsAt)
  })

  const [ready, setReady] = useState(false)
  useLayoutEffect(() => {
    const node = root.current
    if (!node) {
      return
    }
    const measure = () => {
      if (node.clientWidth && node.clientHeight) {
        setReady(true)
        observer.disconnect()
      }
    }
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    measure()
    return () => observer.disconnect()
  }, [])
  useLayoutEffect(() => {
    const node = root.current
    if (!ready || !node) {
      return
    }
    const viewport = mountChart(
      node,
      (index) => reportHover(index),
      (panes) => reportPanes(panes),
      {
        select: (id) => select(id),
        hoverAgent: (id) => hoverAgent(id),
        commit: (command, rollback) => commit(command, rollback),
        reset: () => reset(),
        resize: (panes, rollback) => resize(panes, rollback)
      },
      {
        onAtLatestChange: (next) => reportAtLatest(next),
        onRangeClamped: (clampedTf, startsAt) => reportRangeClamped(clampedTf, startsAt)
      }
    )
    const client = new ChartStudyClient(
      (rows, pending, errors, changed) => {
        viewport.setValues(rows, pending, changed)
        reportValues(rows, errors)
      },
      () => setFailed(true)
    )
    const series = new ChartSeriesClient(() => setSeriesFailed(true))
    mounted.current = { viewport, client, series }
    return () => {
      client.stop()
      series.stop()
      viewport.destroy()
      mounted.current = null
    }
  }, [ready])
  const shown = useInvestmentVisible()
  useLayoutEffect(() => {
    if (!controlsRef) {
      return
    }
    controlsRef.current = {
      zoomToRange: (rangeId) => {
        const bounds = rangeBounds(data.bars, rangeId)
        if (bounds) {
          mounted.current?.viewport.zoomToRange(bounds[0], bounds[1])
        }
      },
      scrollToLatest: () => {
        mounted.current?.viewport.scrollToLatest()
      }
    }
    return () => {
      controlsRef.current = null
    }
  }, [controlsRef, data.bars, ready])
  useLayoutEffect(() => {
    const current = mounted.current
    current?.viewport.visible(shown)
    if (!shown) {
      current?.client.stop()
      current?.series.stop()
    }
  }, [shown, ready])
  const preview =
    tool === 'select' && data.layoutRevision === selection?.layoutRevision ? selection : undefined
  const paint = useEffectEvent((frame: ChartView) => {
    if (!shown) {
      return
    }
    mounted.current?.viewport.paint({
      data: frame,
      tool,
      note,
      magnet,
      pinned,
      t,
      range: preview ? [preview.start, preview.end] : range
    })
  })
  useLayoutEffect(() => {
    const frame = mounted.current?.previous
    if (frame) {
      paint(frame)
    }
  }, [preview, tool, range, magnet, note, pinned, t])

  useLayoutEffect(() => {
    const current = mounted.current
    if (!current || !shown) {
      return
    }
    const show = (bars: ChartBar[]) => {
      const change = barChange(current.previous, data)
      current.viewport.update(data, change, layout, visible, bars)
      current.client.update(data, change, available, pinned)
      current.previous = data
      paint(data)
    }
    if (layout.series === 'heikin') {
      current.series.update(data, (bars) => {
        setSeriesFailed(false)
        show(bars)
      })
    } else {
      current.series.stop()
      show(data.bars)
    }
  }, [data, layout, available, visible, pinned, ready, shown])

  function point(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    return mounted.current?.viewport.timestamp(event.clientX - rect.left, event.clientY - rect.top)
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    const end = point(event)
    setSelection(undefined)
    if (end === undefined || !preview) {
      return
    }
    gestures.commit({
      action: 'select',
      tf,
      revision: preview.revision,
      layoutRevision: preview.layoutRevision,
      from: Math.min(preview.start, end),
      to: Math.max(preview.start, end)
    })
    gestures.reset()
  }

  return (
    <div
      className="min-h-0 min-w-0 flex-1 overflow-y-auto scrollbar-sleek"
      onMouseLeave={() => hover(-1)}
    >
      <div className="relative h-full" style={{ minHeight: chartMinHeight(visible, layout) }}>
        <div
          className="absolute inset-0"
          data-chart-canvas=""
          onDoubleClick={(event) => {
            if (!pinned && tool === 'pan' && !drawing && !hovered) {
              const box = event.currentTarget.getBoundingClientRect()
              const x = event.clientX - box.left
              const y = event.clientY - box.top
              const found = visible.find(({ paneId }) => {
                const bounds = panes[paneId]
                return (
                  paneId !== 'candle_pane' &&
                  bounds &&
                  x >= bounds.left &&
                  x < bounds.left + bounds.width &&
                  y >= bounds.top &&
                  y < bounds.top + bounds.height
                )
              })
              if (found) {
                edit(found)
              }
            }
          }}
          data-chart-style={layout.series}
          data-chart-scale={layout.scale}
          ref={root}
        />
        {tool === 'select' && (
          <div
            className="absolute inset-0 z-10 touch-none cursor-crosshair"
            onPointerDown={(event) => {
              const p = point(event)
              const frame = mounted.current?.previous
              if (!frame || p === undefined || event.button !== 0 || !event.isPrimary) {
                return
              }
              event.currentTarget.setPointerCapture(event.pointerId)
              setSelection({
                start: p,
                end: p,
                revision: frame.revision,
                layoutRevision: frame.layoutRevision
              })
            }}
            onPointerMove={(event) => {
              if (preview) {
                const p = point(event)
                if (p !== undefined) {
                  setSelection({ ...preview, end: p })
                }
              }
            }}
            onPointerUp={finish}
            onLostPointerCapture={() => setSelection(undefined)}
          />
        )}
        {children}
        {!atLatest && data.bars.length > 0 && (
          <div className="absolute right-16 bottom-9 z-20 rounded-md shadow-floating">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              data-chart-go-latest="true"
              onClick={() => mounted.current?.viewport.scrollToLatest()}
            >
              {t('investment.chart.latest', 'Latest')}
              <ArrowRight className="size-3" />
            </Button>
          </div>
        )}
        {hovered && (
          <div className="pointer-events-none absolute top-2 right-16 z-30 rounded-md border bg-popover p-2 text-popover-foreground shadow-floating">
            <AgentDetails drawing={hovered} />
          </div>
        )}
        {drawing && !pinned && (
          <ChartDrawingToolbar
            key={drawing.id}
            drawing={drawing}
            run={gestures.commit}
            layoutRevision={data.layoutRevision}
            close={() => gestures.select()}
          />
        )}
        {seriesFailed && layout.series === 'heikin' && (
          <p
            role="alert"
            className="absolute inset-0 z-30 bg-background p-3 text-xs text-destructive"
          >
            {t(
              'investment.chart.seriesFailed',
              'Heikin Ashi is unavailable. Choose another chart type.'
            )}
          </p>
        )}
        {failed && !pinned && (
          <p
            role="alert"
            className="absolute bottom-6 left-2 z-20 rounded-md bg-background px-2 py-1 text-xs text-destructive"
          >
            {t('investment.chart.studyError', 'Indicator values may be out of date.')}
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setFailed(false)
                const client = mounted.current?.client
                client?.restart()
                client?.update(data, 'reset', available, pinned)
              }}
            >
              {t('common.retry', 'Retry')}
            </Button>
          </p>
        )}
      </div>
    </div>
  )
}
