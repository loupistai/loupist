import type { SeriesMode } from './chart-series'
import type { HeadlineDirection } from './chart-viewport'
import type { CandleBarColorCallback, Chart } from 'klinecharts'
export function colors(node: HTMLElement) {
  const css = getComputedStyle(node)
  const token = (name: string) => css.getPropertyValue(`--${name}`).trim()
  return {
    up: token('status-success'),
    down: token('destructive'),
    ink: token('foreground'),
    muted: token('muted-foreground'),
    grid: token('border'),
    bg: token('background'),
    blue: token('chart-2'),
    amber: token('status-warning')
  }
}
function lastPriceMarkStyle(node: HTMLElement, headlineDir?: HeadlineDirection) {
  const { up, down, muted, bg } = colors(node)
  const direction = { upColor: up, downColor: down, noChangeColor: muted }
  const priceLabel = { color: bg, family: 'Geist', paddingLeft: 8, paddingRight: 8 }
  const lastBadgeColor =
    headlineDir === 'up'
      ? up
      : headlineDir === 'down'
        ? down
        : headlineDir === 'flat'
          ? muted
          : undefined
  return lastBadgeColor
    ? {
        upColor: lastBadgeColor,
        downColor: lastBadgeColor,
        noChangeColor: lastBadgeColor,
        compareRule: 'previous_close' as const,
        text: priceLabel
      }
    : {
        ...direction,
        compareRule: 'previous_close' as const,
        text: priceLabel
      }
}

export function updateLastPriceMark(
  chart: Chart,
  node: HTMLElement,
  headlineDir?: HeadlineDirection
) {
  chart.setStyles({
    candle: {
      priceMark: {
        last: lastPriceMarkStyle(node, headlineDir)
      }
    }
  })
}

export function style(
  chart: Chart,
  node: HTMLElement,
  series: SeriesMode,
  barColor: (index: number) => string | undefined,
  headlineDir?: HeadlineDirection
) {
  const line = series === 'area'
  const type = {
    candles: 'candle_solid',
    hollow: 'candle_up_stroke',
    ohlc: 'ohlc',
    area: 'area',
    heikin: 'candle_solid'
  } as const
  const { up, down, ink, muted, grid, bg, blue } = colors(node)
  const bar: CandleBarColorCallback = ({ current }) => {
    const tint = typeof current?.studyIndex === 'number' ? barColor(current.studyIndex) : undefined
    const color =
      tint ??
      (!current || current.close === current.open
        ? muted
        : current.close > current.open
          ? up
          : down)
    return { color, borderColor: color, wickColor: color }
  }
  const axis = {
    axisLine: { color: grid },
    tickLine: { color: grid },
    tickText: { color: muted, family: 'Geist', size: 11 }
  }
  const priceLabel = { color: bg, family: axis.tickText.family, paddingLeft: 8, paddingRight: 8 }
  const cross = {
    line: { color: muted },
    text: { ...priceLabel, backgroundColor: ink, borderColor: ink }
  }
  chart.overrideXAxis({
    createTicks: ({ defaultTicks, bounding }) =>
      defaultTicks.filter(({ coord, text }) => {
        const halfWidth = Math.ceil((text.length * axis.tickText.size) / 3) + 2
        return coord >= halfWidth && coord + halfWidth <= bounding.width
      })
  })
  const lastPriceMark = lastPriceMarkStyle(node, headlineDir)
  chart.setStyles({
    grid: {
      horizontal: { color: grid, style: 'solid' },
      vertical: { color: grid, style: 'solid' }
    },
    xAxis: axis,
    yAxis: axis,
    separator: { color: grid, activeBackgroundColor: grid },
    crosshair: { horizontal: cross, vertical: cross },
    candle: {
      type: type[series],
      area: {
        value: 'close',
        smooth: false,
        lineColor: blue,
        backgroundColor: [
          { offset: 0, color: 'transparent' },
          { offset: 1, color: `color-mix(in srgb, ${blue} 18%, transparent)` }
        ],
        point: {
          show: true,
          animation: false,
          color: blue,
          radius: 3,
          rippleColor: `color-mix(in srgb, ${blue} 16%, transparent)`
        }
      },
      tooltip: { showRule: 'none' },
      bar,
      priceMark: {
        high: { show: !line, color: muted },
        low: { show: !line, color: muted },
        last: lastPriceMark
      }
    },
    indicator: {
      tooltip: { showRule: 'none' },
      lastValueMark: { show: false }
    }
  })
}
