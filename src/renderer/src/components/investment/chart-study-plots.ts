import { registerIndicator, type Chart } from 'klinecharts'
import { activePlots, plotStyle, type StudyInstance } from '../../../../shared/chart-compute'
import type { ChartBar } from '../../../../shared/rpc-contract/chart-params'
import { pricePane, usesVolumeAxis } from './chart-panes'
import { drawStudy, type Layer, type Trace } from './chart-plot-drawing'
import { traceColor } from './chart-script-visuals'
import { studyKey, type StudyValues, type ViewportRow } from './chart-viewport'

const name = 'loupist_study'
const volumeAxis = 'loupist_volume'

function leftScale(study: StudyInstance, leftAxis?: string) {
  if (study.paneId === pricePane) {
    return usesVolumeAxis(study) ? volumeAxis : undefined
  }
  if (study.paneId !== leftAxis) {
    return
  }
  return study.origin.type === 'VOL' ? volumeAxis : 'loupist_left'
}

registerIndicator<ViewportRow, number, () => Layer>({
  name,
  calc: (_, indicator) => indicator.extendData().rows(),
  shouldUpdate: (prev, current) => ({
    calc: prev.calcParams[0] !== current.calcParams[0],
    draw: true
  }),
  draw: drawStudy
})

function createLayer(
  node: HTMLElement,
  study: StudyInstance,
  rows: Layer['rows'],
  bar: Layer['bar']
): Layer {
  const css = getComputedStyle(node)
  const resolve = (token: string) =>
    token.startsWith('#') ? token : css.getPropertyValue(`--${token}`).trim()
  const levels = new Map<string, number>()
  const traces: Trace[] = []
  for (const plot of activePlots(study)) {
    const style = plotStyle(study, plot)
    if (plot.level !== undefined) {
      levels.set(plot.key, plot.level)
    }
    if (!style.visible || !style.opacity) {
      continue
    }
    traces.push({
      plot,
      style,
      colorKey:
        study.origin.kind === 'script' && !study.styles[plot.key]?.color
          ? `${plot.key}$color`
          : undefined,
      color: resolve(style.color),
      down: resolve(style.downColor ?? style.color)
    })
  }
  return {
    rows,
    bar,
    traces,
    levels,
    behindCandles: study.origin.kind === 'script' && study.paneId === pricePane
  }
}

export function studyPlots(chart: Chart, node: HTMLElement) {
  const attached = new Map<
    string,
    { paneId: string; yAxisId?: string; key: string; bounds: number[]; bars: Trace[] }
  >()
  const barTints: { id: string; trace: Trace }[] = []
  let values: StudyValues = {}
  let rawBars: ChartBar[] = []
  let version = 0

  function install(study: StudyInstance, existing: boolean, yAxisId?: string) {
    const { id } = study
    const paneId = yAxisId ? pricePane : study.paneId
    const layer = createLayer(
      node,
      study,
      () => values[id] ?? [],
      (i) => rawBars[i]
    )
    const keys = new Set<string>()
    const bounds: number[] = []
    for (const { plot, style } of layer.traces) {
      if (
        plot.kind !== 'fill' &&
        plot.kind !== 'hline' &&
        plot.kind !== 'plot' &&
        plot.location !== 'absolute'
      ) {
        continue
      }
      for (const key of plot.kind === 'fill' ? [plot.from, plot.to] : [plot.key]) {
        if (!key) {
          continue
        }
        const level = layer.levels.get(key)
        if (level !== undefined) {
          bounds.push(level)
        } else {
          keys.add(key)
        }
      }
      if (style.plotStyle === 'columns' || style.plotStyle === 'histogram') {
        bounds.push(0)
      }
    }
    const volume =
      yAxisId === volumeAxis || study.origin.type === 'VOL' || study.origin.type === 'OBV'
    const precision = study.origin.kind === 'script' ? study.origin.manifest.precision : undefined
    const options = {
      id,
      paneId,
      yAxisId,
      zLevel: yAxisId ? -1 : 0,
      name,
      extendData: () => layer,
      figures: Array.from(keys, (key) => ({ key })),
      precision:
        paneId === pricePane && !yAxisId
          ? (chart.getSymbol()?.pricePrecision ?? 2)
          : (precision ?? (volume ? 0 : 2)),
      shouldFormatBigNumber:
        volume ||
        ['ADL', 'CHAIKIN_OSC', 'FORCE_INDEX', 'PVT', 'KLINGER'].includes(study.origin.type)
    }
    if (existing) {
      chart.overrideIndicator(options)
    } else {
      if (yAxisId) {
        chart.createYAxis({
          paneId,
          id: yAxisId,
          position: 'left',
          ...(yAxisId === volumeAxis ? { gap: { top: 0.9, bottom: 0.04 } } : {})
        })
      }
      chart.createIndicator(options, true)
    }
    if (paneId !== pricePane || yAxisId) {
      chart.overrideYAxis({
        paneId,
        id: yAxisId,
        createRange: ({ defaultRange }) => {
          const levels =
            yAxisId === volumeAxis
              ? Array.from(attached.values()).flatMap((s) =>
                  s.yAxisId === volumeAxis ? s.bounds : []
                )
              : bounds
          const from = Math.min(defaultRange.from, ...levels)
          const to = Math.max(defaultRange.to, ...levels)
          const range = to - from
          return {
            from,
            to,
            range,
            realFrom: from,
            realTo: to,
            realRange: range,
            displayFrom: from,
            displayTo: to,
            displayRange: range
          }
        }
      })
    }
    return { bounds, bars: layer.traces.filter(({ plot }) => plot.kind === 'bar') }
  }
  return {
    barColor(index: number) {
      for (let i = barTints.length - 1; i >= 0; i--) {
        const { id, trace } = barTints[i]
        const row = values[id]?.[index]
        if (row?.[trace.plot.key] === undefined) {
          continue
        }
        const color = traceColor(trace, row)
        const alpha = trace.style.opacity
        return alpha === 1 ? color : `color-mix(in srgb, ${color} ${alpha * 100}%, transparent)`
      }
      return undefined
    },
    update(studies: StudyInstance[], force = false, leftAxis?: string, bars = rawBars) {
      rawBars = bars
      for (const [id, current] of attached) {
        if (
          !studies.some(
            (s) =>
              s.id === id &&
              s.paneId === current.paneId &&
              leftScale(s, leftAxis) === current.yAxisId
          )
        ) {
          chart.removeIndicator({ id })
          attached.delete(id)
        }
      }
      barTints.length = 0
      for (const study of studies) {
        const { id, paneId } = study
        const key = studyKey(study, true)
        let current = attached.get(id)
        if (force || current?.key !== key) {
          const yAxisId = leftScale(study, leftAxis)
          current = { paneId, key, yAxisId, ...install(study, !!current, yAxisId) }
          attached.set(id, current)
        }
        for (const trace of current.bars) {
          barTints.push({ id, trace })
        }
      }
    },
    setValues(rows: StudyValues, pending = false, changed = rows) {
      const old = values
      values = rows
      version++
      for (const id of attached.keys()) {
        if (old[id] !== rows[id] || (changed[id] && !pending)) {
          chart.overrideIndicator({ name, id, calcParams: [version] })
        }
      }
    }
  }
}
