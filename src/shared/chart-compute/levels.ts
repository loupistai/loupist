import { bucket } from '../chart'
import type { PlotRow, StudyInstance } from './model'
import type { Calculate, Sample } from './rolling'

type Inputs = StudyInstance['params']

function levels(method: Inputs[string], { high, low, close }: Sample, open: number): PlotRow {
  const pivot = method === 'Woodie' ? (high + low + 2 * open) / 4 : (high + low + close) / 3
  const span = high - low
  const row: PlotRow = { pivot }
  if (method === 'Fibonacci' || method === 'Camarilla') {
    const center = method === 'Fibonacci' ? pivot : close
    const weights =
      method === 'Fibonacci' ? [0.382, 0.618, 1] : [1.1 / 12, 1.1 / 6, 1.1 / 4, 1.1 / 2]
    weights.forEach((k, i) => {
      row[`r${i + 1}`] = center + k * span
      row[`s${i + 1}`] = center - k * span
    })
    if (method === 'Camarilla' && low !== 0) {
      row.r5 = (high / low) * close
      row.s5 = 2 * close - row.r5
    }
    return row
  }
  row.r1 = 2 * pivot - low
  row.s1 = 2 * pivot - high
  row.r2 = pivot + span
  row.s2 = pivot - span
  row.r3 = row.r1 + span
  row.s3 = row.s1 - span
  row.r4 = row.r3 + (method === 'Woodie' ? span : pivot - low)
  row.s4 = row.s3 - (method === 'Woodie' ? span : high - pivot)
  if (method !== 'Woodie') {
    row.r5 = row.r4 + pivot - low
    row.s5 = row.s4 + pivot - high
  }
  return row
}

export function pivots(p: Inputs): Calculate {
  const tf = p.anchor === 'Week' ? '1W' : p.anchor === 'Month' ? '1M' : '1D'
  let key = Number.NaN
  let period: Sample | undefined
  let active: PlotRow = {}
  return (bar, commit) => {
    const next = bucket(bar.timestamp, tf)
    const changed = next !== key
    const row = changed && period ? levels(p.method, period, bar.open) : active
    if (commit) {
      period =
        changed || !period
          ? bar
          : { ...bar, high: Math.max(period.high, bar.high), low: Math.min(period.low, bar.low) }
      key = next
      active = row
    }
    return row
  }
}

type Point = { index: number; value: number }
type Swing = { start: Point; extreme: Point; direction: number }

// Keep the closed swing immutable. A replacement tick can undo a tentative reversal.
export class ZigZag {
  private closed?: Swing
  private pending?: Swing
  private percent: number
  constructor(percent: number) {
    this.percent = percent / 100
  }

  private advance(prev: Swing | undefined, point: Point): Swing | undefined {
    if (!Number.isFinite(point.value)) {
      return
    }
    if (!prev) {
      return { start: point, extreme: point, direction: 0 }
    }
    const { start, extreme, direction } = prev
    // Until the first reversal threshold, track both ends of the initial range.
    if (!direction) {
      if (
        point.value - start.value >= Math.abs(start.value) * this.percent &&
        point.value > start.value
      ) {
        return { start, extreme: point, direction: 1 }
      }
      if (
        extreme.value - point.value >= Math.abs(extreme.value) * this.percent &&
        point.value < extreme.value
      ) {
        return { start: extreme, extreme: point, direction: -1 }
      }
      return {
        start: point.value < start.value ? point : start,
        extreme: point.value > extreme.value ? point : extreme,
        direction: 0
      }
    }
    const delta = point.value - extreme.value
    if (direction * delta > 0) {
      return { start, extreme: point, direction }
    }
    if (delta !== 0 && Math.abs(delta) >= Math.abs(extreme.value) * this.percent) {
      return { start: extreme, extreme: point, direction: Math.sign(delta) }
    }
    return prev
  }

  private draw(rows: PlotRow[], swing: Swing) {
    const { start, extreme } = swing
    if (!swing.direction || start === extreme) {
      return
    }
    for (let i = start.index; i <= extreme.index; i++) {
      rows[i] = {
        zigzag:
          start.value +
          (extreme.value - start.value) * ((i - start.index) / (extreme.index - start.index))
      }
    }
  }

  reset(raw: PlotRow[]) {
    const rows: PlotRow[] = raw.map(() => ({}))
    this.closed = this.pending = undefined
    raw.forEach(({ zigzag }, index) => {
      this.closed = this.pending
      this.pending = this.advance(this.closed, { index, value: zigzag })
      if (this.closed && this.closed.start !== this.pending?.start) {
        this.draw(rows, this.closed)
      }
    })
    if (this.pending) {
      this.draw(rows, this.pending)
    }
    return rows
  }

  update(rows: PlotRow[], index: number, value: number, append: boolean) {
    if (append) {
      this.closed = this.pending
    }
    const prev = this.pending
    this.pending = this.advance(this.closed, { index, value })
    rows[index] = {}
    if (this.pending === prev) {
      return [{ index, row: rows[index] }]
    }
    const start = this.closed ? Math.min(this.closed.start.index, this.closed.extreme.index) : index
    for (let i = start; i < index; i++) {
      rows[i] = {}
    }
    if (this.closed && this.closed.start !== this.pending?.start) {
      this.draw(rows, this.closed)
    }
    if (this.pending) {
      this.draw(rows, this.pending)
    }
    return rows.slice(start).map((row, i) => ({ index: start + i, row }))
  }
}
