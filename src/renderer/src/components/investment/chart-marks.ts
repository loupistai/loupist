import type { Chart } from 'klinecharts'
import type { ChartBar, Drawing } from '../../../../shared/rpc-contract/chart-params'
import { bucket } from '../../../../shared/chart'
import { colors } from './chart-theme'
import { defaultLevels, markName, type Layer } from './chart-drawing-figures'
import { drawingLabels } from './chart-labels'
import type { Anchor, ChartGestures, ChartMarks } from './chart-viewport'
import { pricePane } from './chart-panes'
import { drawingGestures } from './chart-drawing-gestures'

function atOrAfter(bars: ChartBar[], timestamp: number) {
  let lo = 0
  let hi = bars.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (bars[mid].timestamp < timestamp) {
      lo = mid + 1
    } else {
      hi = mid
    }
  }
  return bars[lo]
}

export function chartMarks(
  chart: Chart,
  node: HTMLElement,
  gestures: ChartGestures,
  axisId: (id: string) => string | undefined
) {
  let current: ChartMarks | undefined
  let active = new Map<string, string>()
  let palette = colors(node)
  let decimals = 2
  const drawing = drawingGestures(chart, node, gestures, axisId, layer, (id) => {
    if (current && active.has(id)) {
      active.set(id, '')
      reconcile(current)
    }
  })

  function layer(marks: ChartMarks, kind: Layer['kind'], d?: Drawing): Layer {
    const { t } = marks
    const agent = d?.author === 'agent'
    let color = kind === 'buy' ? palette.up : kind === 'sell' ? palette.down : palette.blue
    if (d?.color) {
      color = d.color.startsWith('#')
        ? d.color
        : getComputedStyle(node).getPropertyValue(`--${d.color}`).trim()
    }
    let text = d?.text ?? ''
    if (kind === 'event') {
      text = 'E'
      color = palette.ink
    } else if (kind !== 'range') {
      const labels = drawingLabels(t, d)
      if (['buy', 'sell', 'news', 'earnings'].includes(kind)) {
        const prefix = kind === 'buy' ? '▲ ' : kind === 'sell' ? '▼ ' : ''
        text = prefix + (text || labels[kind])
      }
      if (kind === 'text') {
        text ||= (!d && marks.note.trim()) || t('investment.chart.note', 'Note')
      }
      if (agent) {
        text = `${t('investment.study.agent', 'Agent')} · ${text || labels[kind]}`
      }
    }
    return {
      kind,
      text,
      color: agent && !d?.color ? palette.amber : color,
      bg: palette.bg,
      ink: palette.ink,
      dashed: d?.dashed ?? agent,
      width: d?.width ?? 1,
      levels: d?.levels ?? defaultLevels,
      decimals,
      t
    }
  }

  function reconcile(marks: ChartMarks) {
    const {
      data: { events, drawings, bars, tf },
      range,
      pinned
    } = marks
    const next = new Map<string, string>()
    function add(id: string, kind: Layer['kind'], points: Anchor[], d?: Drawing) {
      const extendData = layer(marks, kind, d)
      const lock = pinned || !d || !!d.locked
      const key = JSON.stringify([points, extendData, lock])
      next.set(id, key)
      if (active.get(id) === key) {
        return
      }
      const overlay = {
        id,
        paneId: pricePane,
        name: markName(points.length),
        lock,
        points,
        // KLineChart merges arrays by index. A getter replaces the whole set of levels.
        extendData: () => extendData,
        needDefaultPointFigure: !lock,
        styles: {
          point: {
            color: palette.bg,
            borderColor: extendData.color,
            activeColor: extendData.color,
            activeBorderColor: palette.bg
          }
        }
      }
      const existing = active.has(id)
      if (existing && (kind !== 'ray' || chart.getOverlays({ id })[0]?.name === overlay.name)) {
        chart.overrideOverlay(overlay)
      } else {
        if (existing) {
          chart.removeOverlay({ id })
        }
        chart.createOverlay({
          ...overlay,
          groupId: d ? 'drawings' : 'annotations',
          mode: 'normal',
          onRightClick: ({ preventDefault }) => preventDefault?.(),
          ...(d && !pinned ? drawing.interactions(d) : {})
        })
      }
    }
    if (range) {
      add(
        'range',
        'range',
        range.map((timestamp) => ({ timestamp, value: 0 }))
      )
    }
    for (const [i, event] of events.entries()) {
      const day = Date.parse(event.eventDate)
      const bar = atOrAfter(bars, bucket(day, tf))
      if (bar && bar.timestamp < day + 86400000) {
        add(`event-${i}`, 'event', [{ timestamp: bar.timestamp, value: 0 }])
      }
    }
    for (const d of drawings) {
      add(
        `drawing-${d.id}`,
        d.kind,
        d.points.map((p) => ({ ...p, timestamp: bucket(p.timestamp, tf) })),
        d
      )
    }
    for (const id of active.keys()) {
      if (!next.has(id)) {
        chart.removeOverlay({ id })
      }
    }
    active = next
  }

  return {
    paint(marks: ChartMarks) {
      const prev = current
      current = marks
      drawing.paint(marks)
      const precision = chart.getSymbol()?.pricePrecision ?? 2
      const { data } = marks
      if (
        prev &&
        prev.t === marks.t &&
        prev.data.tf === data.tf &&
        prev.data.drawings === data.drawings &&
        prev.data.events === data.events &&
        prev.data.bars[0]?.timestamp === data.bars[0]?.timestamp &&
        prev.data.bars.at(-1)?.timestamp === data.bars.at(-1)?.timestamp &&
        decimals === precision &&
        prev.pinned === marks.pinned &&
        prev.range?.[0] === marks.range?.[0] &&
        prev.range?.[1] === marks.range?.[1]
      ) {
        return
      }
      decimals = precision
      reconcile(marks)
    },
    refreshTheme() {
      palette = colors(node)
      if (current) {
        reconcile(current)
      }
    },
    destroy: drawing.destroy
  }
}
