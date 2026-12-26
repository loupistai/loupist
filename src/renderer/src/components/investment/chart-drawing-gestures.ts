import type { Chart, Overlay, OverlayCreate, OverlayEvent } from 'klinecharts'
import { drawingSteps, type Drawing } from '../../../../shared/rpc-contract/chart-params'
import { displayAnchorTimestamp } from './chart-marks'
import { markName, pressedAnchor, type Layer } from './chart-drawing-figures'
import type { Anchor, ChartGestures, ChartMarks } from './chart-viewport'
import { drawingCoordinates } from './chart-drawing-coordinates'
import { pricePane } from './chart-panes'

const draft = 'drawing-draft'

function anchors(overlay: Overlay, count: number): Anchor[] | undefined {
  if (overlay.paneId !== pricePane || overlay.points.length !== count) {
    return
  }
  const result: Anchor[] = []
  for (const { timestamp, value } of overlay.points) {
    if (
      timestamp == null ||
      timestamp < 0 ||
      !Number.isSafeInteger(timestamp) ||
      value == null ||
      !Number.isFinite(value)
    ) {
      return
    }
    result.push({ timestamp, value })
  }
  return result
}

export function drawingGestures(
  chart: Chart,
  node: HTMLElement,
  gestures: ChartGestures,
  axisId: (id: string) => string | undefined,
  layer: (marks: ChartMarks, kind: Drawing['kind']) => Layer,
  refresh: (id: string) => void
) {
  let current: ChartMarks | undefined
  let armed = false
  let temporary = false

  const { insidePrice, priceAt, grabPrice } = drawingCoordinates(
    chart,
    node,
    axisId,
    () => current?.data.bars
  )
  const mode = () => (temporary ? 'weak_magnet' : (current?.magnet ?? 'normal'))
  const win = node.ownerDocument.defaultView
  const mac = win?.navigator.userAgent.includes('Mac')
  function modifier(event: KeyboardEvent | PointerEvent) {
    temporary = mac ? event.metaKey : event.ctrlKey
  }
  function release() {
    temporary = false
  }
  function disarm() {
    if (!armed) {
      return
    }
    armed = false
    chart.removeOverlay({ id: draft })
  }

  function snap(event: OverlayEvent<unknown>, index: number) {
    const point = event.overlay.points[index]
    const target = priceAt(event, mode())
    if (point && target) {
      point.value = target.value
    }
  }

  // 10.1.1 can reassign an unstarted overlay to the hovered pane despite an explicit paneId.
  function arm(event: PointerEvent) {
    modifier(event)
    const marks = current
    if (marks && !marks.pinned && event.type === 'pointerdown' && marks.tool === 'pan') {
      gestures.select()
    }
    if (!marks || marks.pinned || marks.tool === 'pan' || marks.tool === 'select') {
      return
    }
    if (!insidePrice(event)) {
      if (armed && chart.getOverlays({ id: draft })[0]?.currentStep === 1) {
        disarm()
      }
      return
    }
    if (armed) {
      return
    }
    const kind = marks.tool
    const count = drawingSteps(kind)
    const { layoutRevision } = marks.data
    const extendData = layer(marks, kind)
    armed = true
    chart.createOverlay({
      id: draft,
      groupId: 'drawings',
      paneId: pricePane,
      name: markName(count),
      mode: 'normal',
      needDefaultPointFigure: true,
      extendData: () => extendData,
      onDrawing: (event) => snap(event, event.overlay.currentStep - 1),
      onRightClick: ({ preventDefault }) => {
        preventDefault?.()
        disarm()
        gestures.reset()
      },
      onDrawEnd: ({ overlay }) => {
        const points = anchors(overlay, count)
        disarm()
        gestures.reset()
        if (points) {
          const text =
            kind === 'text'
              ? marks.note.trim() || marks.t('investment.chart.note', 'Note')
              : undefined
          gestures.commit({ action: 'draw', kind, points, text, layoutRevision })
        }
      }
    })
  }

  function interactions(d: Drawing): Partial<OverlayCreate> {
    const { id } = d
    let revision: number | undefined
    let origin: number | undefined
    let logarithm = false
    let moving = false
    return {
      onClick: () => gestures.select(id),
      onSelected: () => gestures.select(id),
      ...(d.author === 'agent'
        ? {
            onMouseEnter: () => gestures.hoverAgent(id),
            onMouseLeave: () => gestures.hoverAgent()
          }
        : {}),
      onPressedMoveStart: (event) => {
        revision = current?.data.layoutRevision
        origin = grabPrice(event)
        logarithm = chart
          .getYAxes({ paneId: pricePane })
          .some((a) => a.position === 'right' && a.name === 'logarithm')
        moving = false
        gestures.select(id)
      },
      onPressedMoving: (event) => {
        moving = true
        if (!insidePrice(event)) {
          refresh(event.overlay.id)
          return
        }
        if (event.figure?.type === 'circle') {
          const index = pressedAnchor.get(event.overlay.points)
          if (index !== undefined) {
            snap(event, index)
          }
          return
        }
        // Keep the native horizontal offset. Only the drop target should snap, never the grab.
        const points = event.overlay.points
        const offset = points.length === 1 && d.kind !== 'level'
        const target = priceAt(event, offset ? 'normal' : mode())
        const start = current?.data.drawings.find((item) => item.id === id)?.points
        if (!target || origin == null || !start) {
          return
        }
        if (d.kind === 'level' && target.timestamp != null) {
          points[0] = target
          return
        }
        for (const [i, point] of points.entries()) {
          const value = start[i]?.value
          if (value != null) {
            if (value === origin) {
              point.value = target.value
            } else {
              point.value =
                logarithm && origin > 0
                  ? value * (target.value / origin)
                  : value + (target.value - origin)
            }
            if (offset && mode() !== 'normal') {
              point.value = priceAt(event, mode(), point)?.value ?? point.value
            }
          }
        }
      },
      onPressedMoveEnd: (event) => {
        const { overlay } = event
        if (!moving || revision == null) {
          return
        }
        moving = false
        const original = current?.data.drawings.find((row) => row.id === id)
        if (!original || !current) {
          return
        }
        const { tf, layoutRevision, bars, sessionTimezone } = current.data
        const rollback = () => refresh(overlay.id)
        const points = anchors(overlay, original.points.length)
        if (!insidePrice(event) || !points || layoutRevision !== revision) {
          rollback()
          return
        }
        // Preserve the underlying anchor timestamp across timeframe switches and vertical edits.
        for (const [i, p] of points.entries()) {
          const before = original.points[i]
          if (p.timestamp === displayAnchorTimestamp(bars, before.timestamp, tf, sessionTimezone)) {
            p.timestamp = before.timestamp
          }
        }
        gestures.commit({ action: 'draw-update', id, patch: { points }, layoutRevision }, rollback)
      }
    }
  }

  win?.addEventListener('keydown', modifier)
  win?.addEventListener('keyup', modifier)
  win?.addEventListener('blur', release)
  node.addEventListener('pointermove', arm)
  node.addEventListener('pointerdown', arm)
  return {
    paint(marks: ChartMarks) {
      const prev = current
      current = marks
      if (
        prev?.tool !== marks.tool ||
        prev?.note !== marks.note ||
        prev?.data.layoutRevision !== marks.data.layoutRevision ||
        marks.pinned
      ) {
        disarm()
      }
    },
    interactions,
    destroy() {
      win?.removeEventListener('keydown', modifier)
      win?.removeEventListener('keyup', modifier)
      win?.removeEventListener('blur', release)
      node.removeEventListener('pointermove', arm)
      node.removeEventListener('pointerdown', arm)
    }
  }
}
