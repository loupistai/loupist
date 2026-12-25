import { useRef, type KeyboardEvent } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { useLatestHandler } from '@/lib/use-latest-handler'
import { supports, type ChartView } from '../../../../shared/chart'
import { intervals, type Timeframe } from '../../../../shared/rpc-contract/chart-params'
import type { RunChart, ChartReadout } from './chart-studies'
import type { useChartInteractions } from './use-chart-interactions'

export function barIndex(bars: ChartView['bars'], timestamp: number) {
  let low = 0,
    high = bars.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (bars[mid].timestamp < timestamp) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return bars[low]?.timestamp === timestamp ? low : -1
}

export function useChartSelection(
  data: ChartView | undefined,
  pinned: boolean,
  table: boolean,
  readout: ChartReadout,
  run: RunChart,
  setError: (message: string) => void,
  tools: ReturnType<typeof useChartInteractions>,
  openPicker: () => void,
  onTimeframe?: (tf: Timeframe) => void
) {
  const t = useTranslate()
  const { drawing, gestures, setTool } = tools
  const cursor = useRef<number | undefined>(undefined)
  const anchor = useRef<number | undefined>(undefined)
  function clearCursor() {
    cursor.current = undefined
    anchor.current = undefined
  }
  const switchTimeframe = useLatestHandler((value: Timeframe) => {
    setTool('pan')
    clearCursor()
    readout.hover(-1)
    onTimeframe?.(value)
  })
  const stepTimeframe = (delta: -1 | 1) => {
    if (!data || pinned || !onTimeframe) {
      return
    }
    const resolutions = data.resolutions ?? [data.resolution]
    const available = intervals.filter(
      (value) => data.sample || resolutions.some((r) => supports(r, value))
    )
    const next = available[available.indexOf(data.tf) + delta]
    if (next && next !== data.tf) {
      switchTimeframe(next)
    }
  }
  const select = useLatestHandler((index: number, extend: boolean) => {
    if (!data?.bars.length) {
      return
    }
    const { bars, tf, revision, layoutRevision } = data
    const i = Math.min(Math.max(0, index), bars.length - 1)
    if (!extend || anchor.current == null) {
      anchor.current = extend ? (cursor.current ?? bars.at(-1)!.timestamp) : bars[i].timestamp
    }
    const start = barIndex(bars, anchor.current)
    if (start === -1) {
      clearCursor()
      setError(t('investment.chart.selectAgain', 'The chart changed. Select the bars again.'))
      return
    }
    cursor.current = bars[i].timestamp
    readout.hover(i)
    if (pinned) {
      return
    }
    run({
      action: 'select',
      from: bars[Math.min(i, start)].timestamp,
      to: bars[Math.max(i, start)].timestamp,
      revision,
      layoutRevision,
      tf
    })
  })
  const cite = useLatestHandler((timestamp: number) => {
    const index = barIndex(data?.bars ?? [], timestamp)
    if (index === -1) {
      setError(t('investment.chart.selectAgain', 'The chart changed. Select the bars again.'))
      return
    }
    select(index, false)
  })
  function key(e: KeyboardEvent) {
    if (!data) {
      return
    }
    const { bars, layoutRevision } = data
    if (
      !(e.target instanceof Node) ||
      !e.currentTarget.contains(e.target) ||
      (e.target instanceof Element && !!e.target.closest('[data-chart-script-editor]')) ||
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLTextAreaElement ||
      (e.target instanceof HTMLElement && e.target.isContentEditable) ||
      e.ctrlKey ||
      e.metaKey ||
      e.altKey ||
      e.defaultPrevented ||
      e.nativeEvent.isComposing
    ) {
      return
    }
    if (e.key === '/' && !table && !pinned && bars.length) {
      e.preventDefault()
      e.stopPropagation()
      openPicker()
      return
    }
    if ((e.key === '[' || e.key === ']') && !pinned && onTimeframe) {
      e.preventDefault()
      e.stopPropagation()
      stepTimeframe(e.key === '[' ? -1 : 1)
      return
    }
    if (
      !pinned &&
      drawing &&
      (e.target === e.currentTarget ||
        (e.target instanceof Element &&
          e.target.closest('[data-drawing-toolbar],[data-chart-canvas]'))) &&
      !table &&
      (e.key === 'Backspace' || e.key === 'Delete')
    ) {
      e.preventDefault()
      e.stopPropagation()
      gestures.commit({ action: 'draw-delete', id: drawing.id, layoutRevision })
      return
    }
    if (e.key === 'Escape') {
      setTool('pan')
      return
    }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      e.stopPropagation()
      const at = cursor.current === undefined ? bars.length - 1 : barIndex(bars, cursor.current)
      if (at === -1) {
        clearCursor()
        setError(t('investment.chart.selectAgain', 'The chart changed. Select the bars again.'))
        return
      }
      select(at + (e.key === 'ArrowLeft' ? -1 : 1), e.shiftKey)
    }
  }
  return { select, cite, key, clearCursor, switchTimeframe }
}
