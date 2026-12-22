import type { PlotRow, StudyValue } from '../chart-compute/model'
import type { Sample } from '../chart-compute/rolling'
import { barSample, sourceValue } from '../chart-compute/ta-kernel'
import { maxBars, type ChartBar } from '../rpc-contract/chart-params'
import type { ScriptManifest } from './contracts'
import { fail, maxLookback, start, unsupported, type Position } from './diagnostic'

export type ValueType = 'number' | 'bool' | 'color' | 'string' | 'na'
export type Cell = {
  readonly type: ValueType
  mode: 'literal' | 'input' | 'series'
  value: number
  local?: boolean
}

export type Frame = {
  sample: Sample
  index: number
  commit: boolean
  row: PlotRow
  fuel: number
}

type Node = { at: Position; cost: number; run: (frame: Frame) => void }
const barFuel = 50_000

export function spend(frame: Frame, at: Position, cost = 1) {
  frame.fuel -= cost
  if (frame.fuel < 0) {
    fail(at, 'GAS_LIMIT', 'Operation limit reached. Shorten loops or simplify the study.')
  }
}

export function run(nodes: Node[], frame: Frame) {
  for (const node of nodes) {
    spend(frame, node.at, node.cost)
    node.run(frame)
  }
}

export function constant(value: number, type: ValueType = 'number'): Cell {
  return { type, mode: 'literal', value }
}

export function finite(value: number) {
  return Number.isFinite(value) ? value : Number.NaN
}

export function requireType(at: Position, cell: Cell, type: ValueType) {
  if (cell.type !== type && cell.type !== 'na') {
    fail(at, 'TYPE_ERROR', `Expected ${type}, received ${cell.type}.`)
  }
}

export function numeric(at: Position, cell: Cell, min: number, max: number, integer = false) {
  requireType(at, cell, 'number')
  const n = cell.value
  if (
    cell.mode === 'series' ||
    !Number.isFinite(n) ||
    n < min ||
    n > max ||
    (integer && !Number.isInteger(n))
  ) {
    const kind = integer ? 'an integer' : 'a number'
    fail(at, 'INVALID_INPUT', `Use a constant or input with ${kind} from ${min} to ${max}.`)
  }
  return n
}

export class Graph {
  readonly manifest: ScriptManifest = { name: '', overlay: false, inputs: [], plots: [] }
  readonly strings: string[] = []
  readonly sources = new Map<string, Cell>()
  readonly nodes: Node[] = []
  private readonly saves: ((index: number) => void)[] = []
  private scratch = 0
  private columns = 0
  private expansion = 0
  private used = 0
  private block = this.nodes
  loop = 0
  historySize = 0
  opsUsed = 0

  constructor(readonly params: Record<string, StudyValue>) {}

  enter(at: Position) {
    if (++this.expansion > 8192) {
      fail(at, 'LIMIT_EXCEEDED', 'Reduce the size of the study or the number of function calls.')
    }
  }

  reserve(at: Position, bytes: number) {
    this.scratch += bytes
    if (!(this.scratch <= 32 * 1024 * 1024)) {
      fail(at, 'LIMIT_EXCEEDED', 'Reduce window sizes or the number of series.')
    }
  }

  output(at: Position, columns: number) {
    const extra = Math.max(0, this.columns + columns - 32)
    this.columns += columns
    this.reserve(at, Math.min(extra, columns) * maxBars * 32)
  }

  emit(at: Position, run: Node['run'], cost = 1) {
    this.block.push({ at, run, cost })
  }

  nested(build: () => void) {
    const parent = this.block
    this.block = []
    this.loop++
    build()
    this.loop--
    const result = this.block
    this.block = parent
    return result
  }

  stateful(at: Position) {
    if (this.loop) {
      unsupported(
        at,
        'stateful calls inside loops. Calculate the series before the loop and use [i]'
      )
    }
  }

  series(type: ValueType = 'number'): Cell {
    return { type, mode: 'series', value: Number.NaN, local: !!this.loop }
  }

  source(name: string) {
    let value = this.sources.get(name)
    if (!value) {
      value = { type: 'number', mode: 'series', value: Number.NaN }
      this.sources.set(name, value)
    }
    return value
  }

  string(text: string) {
    let id = this.strings.indexOf(text)
    if (id < 0) {
      id = this.strings.push(text) - 1
    }
    return constant(id, 'string')
  }

  derive(at: Position, type: ValueType, args: Cell[], calculate: () => number, cost = args.length) {
    if (args.every((arg) => arg.mode !== 'series')) {
      const cell = constant(finite(calculate()), type)
      if (args.some((arg) => arg.mode === 'input')) {
        cell.mode = 'input'
      }
      return cell
    }
    const cell = this.series(type)
    this.emit(
      at,
      () => {
        cell.value = finite(calculate())
      },
      cost
    )
    return cell
  }

  declare(
    at: Position,
    initial: Cell,
    persistent: boolean,
    mutable: boolean,
    type: ValueType,
    guard?: Cell
  ) {
    if (!persistent && !mutable && initial.mode !== 'series') {
      return type === initial.type ? initial : { ...initial, type }
    }
    const slot = this.series(type)
    let saved: number | undefined
    if (persistent) {
      this.stateful(at)
      this.saves.push(() => {
        if (!guard || guard.value) {
          saved = slot.value
        }
      })
    }
    this.emit(at, () => {
      slot.value = saved ?? (persistent && guard && !guard.value ? Number.NaN : initial.value)
    })
    return slot
  }

  history(at: Position, series: Cell, offset: Cell) {
    if (series.local) {
      unsupported(at, 'history of loop-local values')
    }
    requireType(at, offset, 'number')
    const count = offset.mode === 'series' ? maxLookback : numeric(at, offset, 0, maxLookback, true)
    if (count === 0) {
      return series
    }
    const result = this.series(series.type)
    this.reserve(at, count * Float64Array.BYTES_PER_ELEMENT)
    let ring: Float64Array | undefined
    this.saves.push((index) => {
      ring ??= new Float64Array(count)
      ring[index % count] = series.value
    })
    this.emit(at, (frame) => {
      const n = offset.value
      if (Number.isNaN(n)) {
        result.value = Number.NaN
        return
      }
      if (!Number.isInteger(n) || n < 0 || n > count) {
        fail(at, 'INVALID_INPUT', `History must look back 0 to ${maxLookback} bars.`)
      }
      result.value =
        n === 0
          ? series.value
          : ring && frame.index >= n
            ? ring[(frame.index - n) % count]
            : Number.NaN
    })
    return result
  }

  sample(bar: ChartBar, index: number, commit: boolean) {
    const sample = barSample(bar)
    const totalFuel = Math.max(20_000_000, Math.max(this.historySize, index + 1) * 2500)
    const fuel = Math.min(totalFuel - this.used, barFuel)
    const frame: Frame = { sample, index, commit, fuel, row: {} }
    spend(frame, start, this.sources.size + this.saves.length)
    for (const [name, cell] of this.sources) {
      cell.value =
        name === 'bar_index'
          ? index
          : name === 'time'
            ? bar.timestamp
            : finite(sourceValue(sample, name))
    }
    run(this.nodes, frame)
    this.opsUsed = this.used + fuel - frame.fuel
    if (commit) {
      this.used = this.opsUsed
      for (const save of this.saves) {
        save(index)
      }
    }
    // A copy compacts wide rows built one field at a time in V8.
    return this.columns > 19 ? { ...frame.row } : frame.row
  }
}
