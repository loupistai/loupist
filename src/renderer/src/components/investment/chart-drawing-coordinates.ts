import type { Chart, Overlay, OverlayEvent } from 'klinecharts'
import type { ChartBar } from '../../../../shared/rpc-contract/chart-params'
import { pricePane } from './chart-panes'
import type { Magnet } from './chart-viewport'

export function drawingCoordinates(
  chart: Chart,
  node: HTMLElement,
  axisId: (id: string) => string | undefined,
  bars: () => ChartBar[] | undefined
) {
  // Touch ends use the destination widget's coordinates. Mouse releases use the source.
  function insidePrice(event: PointerEvent | OverlayEvent<unknown>) {
    const pane = chart.getSize(pricePane, 'main')
    const win = node.ownerDocument.defaultView
    if (!win || !pane || event.pageX == null || event.pageY == null) {
      return false
    }
    const rect = node.getBoundingClientRect()
    const x = event.pageX - win.scrollX - rect.left - pane.left
    const y = event.pageY - win.scrollY - rect.top - pane.top
    return x >= 0 && x < pane.width && y >= 0 && y < pane.height
  }

  const priceAxis = () => ({ paneId: pricePane, yAxisId: axisId(pricePane), absolute: true })

  // A press can hit the line before its handles appear. Avoid rounding an exact endpoint to a pixel.
  function grabPrice(event: OverlayEvent<unknown>) {
    const { overlay, x, y } = event
    const pane = chart.getSize(pricePane, 'main')
    if (overlay.points.length > 1 && pane && x != null && y != null) {
      const coords = chart.convertToPixel(overlay.points, priceAxis())
      if (Array.isArray(coords)) {
        const i = coords.findIndex((p) => p.x === Math.round(x) && p.y === Math.round(y + pane.top))
        if (i !== -1) {
          return overlay.points[i].value
        }
      }
    }
    return priceAt(event, 'normal')?.value
  }

  // Native magnets use displayed candles. Resolve against the actual OHLC, even on synthetic series.
  function priceAt(
    event: OverlayEvent<unknown>,
    magnet: Magnet,
    translated?: Overlay['points'][number]
  ) {
    const { overlay, x, y } = event
    const pane = chart.getSize(pricePane, 'main')
    if (overlay.paneId !== pricePane || !pane || x == null || y == null) {
      return
    }
    const filter = priceAxis()
    const position = translated ?? chart.convertFromPixel([{ x, y: y + pane.top }], filter)
    const p = Array.isArray(position) ? position[0] : position
    if (p?.dataIndex == null || p.value == null) {
      return
    }
    const target: { value: number; timestamp?: number } = { value: p.value }
    const bar = bars()?.[p.dataIndex]
    if (!bar || magnet === 'normal') {
      return target
    }
    const prices = [bar.open, bar.high, bar.low, bar.close].filter((v): v is number => v != null)
    const pixels = chart.convertToPixel(
      (translated ? [...prices, p.value] : prices).map((value) => ({ value })),
      filter
    )
    if (!Array.isArray(pixels)) {
      return target
    }
    const anchorY = translated ? pixels.pop()?.y : y + pane.top
    if (anchorY == null) {
      return target
    }
    let closest = magnet === 'weak_magnet' ? overlay.modeSensitivity : Infinity
    for (const [i, pixel] of pixels.entries()) {
      if (pixel.y == null) {
        continue
      }
      const distance = Math.abs(pixel.y - anchorY)
      if (distance <= closest) {
        closest = distance
        target.value = prices[i]
        target.timestamp = bar.timestamp
      }
    }
    return target
  }

  return { insidePrice, priceAt, grabPrice }
}
