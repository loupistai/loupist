import type { AxisRange, Chart } from 'klinecharts'
import type { StudyInstance } from '../../../../shared/chart-compute/model'
import type { ChartLayout } from '../../../../shared/rpc-contract/chart-params'
import type { PaneBounds } from './chart-viewport'

type SavedPanes = NonNullable<ChartLayout['panes']>
export const pricePane = 'candle_pane'
const collapsedHeight = 32
const minHeight = 72
export const paneHeight = (height = 100) => Math.min(4096, Math.max(minHeight, height))

export function usesVolumeAxis(study: StudyInstance) {
  return (
    study.origin.kind === 'builtin' &&
    study.paneId === pricePane &&
    study.params.source === 'volume'
  )
}

function paneRows(studies: StudyInstance[], layout: ChartLayout) {
  const saved = new Map(layout.panes?.map((p) => [p.id, p]))
  return [
    pricePane,
    ...studies.map((s) => s.paneId).filter((id) => id !== pricePane && id !== layout.leftAxis)
  ].map((id) => {
    const pane = saved.get(id)
    return {
      id,
      height: paneHeight(pane?.height),
      collapsed: !!pane?.collapsed
    }
  })
}

export function chartMinHeight(studies: StudyInstance[], layout: ChartLayout) {
  const panes = paneRows(studies, layout)
  if (panes.some((p) => p.id === layout.maximized)) {
    return
  }
  // Reserve the flexible price pane and X axis even in splits smaller than a saved layout.
  return panes
    .slice(1)
    .reduce(
      (size, p) => size + 1 + (p.collapsed ? collapsedHeight : p.height),
      layout.panes?.some((p) => p.height) ? minHeight + 25 : 180
    )
}

function firstClose(chart: Chart) {
  // The engine's visibleRange.from ignores the right margin. Use the first candle center in view.
  const points = chart.convertFromPixel([{ x: chart.getBarSpace().halfBar - 0.5 }])
  const index = (Array.isArray(points) ? points[0] : points)?.dataIndex ?? 0
  return chart.getDataList()[Math.max(0, index)]?.close
}

function percentageRange(defaultRange: AxisRange, base?: number): AxisRange {
  if (!base) {
    return defaultRange
  }
  // A flat native percentage range loses its inverse transform, including for a one-bar pin.
  const pad = defaultRange.range === 0 ? Math.abs(base) / 20000 : 0
  const from = defaultRange.from - pad
  const to = defaultRange.to + pad
  const realFrom = ((from - base) / Math.abs(base)) * 100
  const realTo = ((to - base) / Math.abs(base)) * 100
  return {
    from,
    to,
    range: to - from,
    realFrom,
    realTo,
    realRange: realTo - realFrom,
    displayFrom: realFrom,
    displayTo: realTo,
    displayRange: realTo - realFrom
  }
}

export function chartPanes(
  chart: Chart,
  node: HTMLElement,
  onPanes: (bounds: Record<string, PaneBounds>) => void,
  onLayout: (panes: SavedPanes, rollback: () => void) => void
) {
  let active = [pricePane]
  let layout: ChartLayout = {}
  let scale: ChartLayout['scale']
  let tickBase: number | undefined
  let previousStudies: StudyInstance[] | undefined
  let previousLayout: ChartLayout | undefined
  let geometry = ''
  let measured = ''
  let refresh: ReturnType<typeof setTimeout> | undefined
  let frame = 0
  let dragging = false
  let generation = 0
  const axisId = (paneId: string) =>
    chart.getYAxes({ paneId }).find((axis) => axis.position === 'right')?.id

  function measure() {
    if (frame) {
      return
    }
    frame = requestAnimationFrame(() => {
      frame = 0
      // 10.1.1 reuses stale percentage ticks if the price extrema haven't changed.
      if (scale === 'percentage' && firstClose(chart) !== tickBase) {
        clearTimeout(refresh)
        refresh = setTimeout(() => {
          if (node.clientWidth && scale === 'percentage' && firstClose(chart) !== tickBase) {
            chart.resize()
          }
        }, 120)
      }
      const bounds: Record<string, PaneBounds> = {}
      for (const id of active) {
        const size = chart.getSize(id, 'main')
        if (size?.height && size.width) {
          const { left, top, width, height } = size
          bounds[id] = { left, top, width, height }
        }
      }
      const key = JSON.stringify(bounds)
      if (key !== measured) {
        measured = key
        onPanes(bounds)
      }
    })
  }

  function drag() {
    dragging = true
    measure()
  }

  function commit() {
    if (!dragging) {
      return
    }
    dragging = false
    const gesture = ++generation
    const changed: { id: string; height: number }[] = []
    const panes = new Map(layout.panes?.map((p) => [p.id, p]))
    for (const id of active) {
      const pane = panes.get(id)
      if (id !== pricePane && !pane?.collapsed) {
        const height = chart.getSize(id)?.height
        if (height) {
          const previous = paneHeight(pane?.height)
          if (previous !== height) {
            changed.push({ id, height: previous })
          }
          panes.set(id, { ...pane, id, height: paneHeight(height) })
        }
      }
    }
    if (changed.length) {
      onLayout([...panes.values()], () => {
        if (generation === gesture && !dragging) {
          for (const pane of changed) {
            chart.setPaneOptions(pane)
          }
          measure()
        }
      })
    }
  }

  const observer = new ResizeObserver(measure)
  const main = chart.getDom(pricePane, 'main')
  if (main) {
    observer.observe(main)
  }
  const win = node.ownerDocument.defaultView
  chart.subscribeAction('onPaneDrag', drag)
  win?.addEventListener('pointerup', commit, true)
  win?.addEventListener('pointercancel', commit, true)
  win?.addEventListener('blur', commit)

  return {
    measure,
    observe(value: boolean) {
      if (value && main) {
        observer.observe(main)
        measure()
      } else {
        observer.disconnect()
      }
    },
    ids: () => active,
    axisId,
    update(studies: StudyInstance[], next: ChartLayout) {
      layout = next
      const mode = layout.scale ?? 'normal'
      if (mode !== scale) {
        scale = mode
        chart.overrideYAxis({
          paneId: pricePane,
          id: axisId(pricePane),
          name: mode,
          ...(mode === 'percentage'
            ? {
                createRange: ({ defaultRange }) => {
                  const base = firstClose(chart)
                  if (base !== tickBase) {
                    measure()
                  }
                  return percentageRange(defaultRange, base)
                }
              }
            : {}),
          createTicks: ({ defaultTicks }) => {
            if (mode === 'percentage') {
              tickBase = firstClose(chart)
            }
            // The engine can round adjacent ticks to the same label.
            const repeated = defaultTicks.some(
              (tick, i) => i > 0 && tick.text === defaultTicks[i - 1].text
            )
            return repeated
              ? defaultTicks.map((tick) => ({
                  ...tick,
                  text: String(tick.value) + (mode === 'percentage' ? '%' : '')
                }))
              : defaultTicks
          }
        })
        measure()
      }
      if (previousStudies === studies && previousLayout === next) {
        return
      }
      previousStudies = studies
      previousLayout = next
      const panes = paneRows(studies, layout)
      const key = JSON.stringify([panes, layout.maximized])
      if (geometry === key) {
        return
      }
      dragging = false
      generation++
      geometry = key
      const maximized = panes.find((p) => p.id === layout.maximized)
      active = maximized ? [maximized.id] : panes.map((p) => p.id)
      for (const [order, pane] of panes.entries()) {
        const { id, height, collapsed } = pane
        const options = chart.getPaneOptions(id)
        if (!options || Array.isArray(options)) {
          continue
        }
        const state = pane === maximized ? 'maximize' : collapsed ? 'minimize' : 'normal'
        const minimum = collapsed ? collapsedHeight : minHeight
        if (
          options.order !== order ||
          options.state !== state ||
          options.minHeight !== minimum ||
          (id !== pricePane && options.height !== height)
        ) {
          chart.setPaneOptions({
            id,
            state,
            minHeight: minimum,
            ...(id !== pricePane ? { height } : {}),
            ...(options.order !== order ? { order } : {})
          })
        }
      }
      measure()
    },
    destroy() {
      generation++
      chart.unsubscribeAction('onPaneDrag', drag)
      win?.removeEventListener('pointerup', commit, true)
      win?.removeEventListener('pointercancel', commit, true)
      win?.removeEventListener('blur', commit)
      observer.disconnect()
      clearTimeout(refresh)
      cancelAnimationFrame(frame)
    }
  }
}
