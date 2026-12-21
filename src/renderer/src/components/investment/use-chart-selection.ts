import { useRef, useState, type KeyboardEvent } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { useLatestHandler } from '@/lib/use-latest-handler'
import type { ChartView } from '../../../../shared/chart'
import type { RunChart, ChartReadout } from './chart-studies'
import type { useChartInteractions } from './use-chart-interactions'

export function useChartSelection(
  data: ChartView | undefined,
  pinned: boolean,
  table: boolean,
  readout: ChartReadout,
  run: RunChart,
  setError: (message: string) => void,
  tools: ReturnType<typeof useChartInteractions>,
  openPicker: () => void
) {
  const t = useTranslate()
  const { drawing, gestures, setTool } = tools
  const [cursor, setCursor] = useState<number>()
  const anchor = useRef<number | undefined>(undefined)
  const select = useLatestHandler((index: number, extend: boolean) => {
    if (!data?.bars.length) {
      return
    }
    const { bars, tf, revision, layoutRevision } = data
    const i = Math.min(Math.max(0, index), bars.length - 1)
    if (!extend || anchor.current == null) {
      anchor.current = extend ? (cursor ?? bars.length - 1) : i
    }
    const start = Math.min(anchor.current, bars.length - 1)
    setCursor(i)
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
    const index = data?.bars.findIndex((bar) => bar.timestamp === timestamp) ?? -1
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
      select((cursor ?? bars.length - 1) + (e.key === 'ArrowLeft' ? -1 : 1), e.shiftKey)
    }
  }
  function clearCursor() {
    setCursor(undefined)
    anchor.current = undefined
  }
  return { select, cite, key, clearCursor }
}
