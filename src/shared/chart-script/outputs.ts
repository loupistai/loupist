import { plotStyles, type PlotDef } from '../chart-compute/model'
import { Arguments, type Read } from './arguments'
import { fail, type Position } from './diagnostic'
import { requireType, type Cell, type Graph } from './graph'
import { rgb } from './inputs'
import { lineStyles, locations, shapes } from './language'
import type { Call } from './parser'

const signatures = new Map<string, [PlotDef['kind'], string[]]>([
  ['plot', ['plot', ['series', 'title', 'color', 'linewidth', 'style']]],
  ['hline', ['hline', ['price', 'title', 'color', 'linestyle', 'linewidth']]],
  ['fill', ['fill', ['plot1', 'plot2', 'color', 'title']]],
  ['plotshape', ['shape', ['series', 'title', 'style', 'location', 'color']]],
  ['plotchar', ['char', ['series', 'title', 'char', 'location', 'color']]],
  ['bgcolor', ['background', ['color', 'title']]],
  ['barcolor', ['bar', ['color', 'title']]],
  ['signal', ['signal', ['condition', 'title']]],
  ['alertcondition', ['signal', ['condition', 'title']]]
])

function assignColor(at: Position, plot: PlotDef, color?: Cell) {
  if (!color) {
    if (plot.kind === 'fill') {
      plot.style.opacity = 0.1
    }
    return
  }
  requireType(at, color, 'color')
  if (color.mode !== 'literal') {
    return color
  }
  if (!Number.isFinite(color.value)) {
    plot.style.opacity = 0
    return
  }
  plot.style.color = rgb(color.value)
  const alpha = color.value & 255
  if (alpha !== 255) {
    plot.style.opacity = alpha / 255
  }
  return undefined
}

function displayValue(at: Position, value: number) {
  const magnitude = Math.abs(value)
  if (magnitude > Number.MAX_SAFE_INTEGER) {
    fail(at, 'LIMIT_EXCEEDED', 'Rescale this value to fit the chart range.')
  }
  return value === 0 ? 0 : value
}

function emit(graph: Graph, at: Position, plot: PlotDef, value?: Cell, dynamic?: Cell) {
  const { kind, key, location, style } = plot
  if (kind === 'fill' && !dynamic) {
    return
  }
  graph.output(at, dynamic && kind !== 'fill' ? 2 : 1)
  const colorKey = `${key}$color`
  graph.emit(at, ({ row }) => {
    if (dynamic) {
      row[colorKey] = dynamic.value || 0
    }
    if (kind === 'bar' || kind === 'background') {
      if (dynamic ? (dynamic.value & 255) !== 0 : style.opacity !== 0) {
        row[key] = 1
      }
    } else if (value && Number.isFinite(value.value)) {
      if (kind === 'plot' || kind === 'hline' || location === 'absolute') {
        row[key] = displayValue(at, value.value)
      } else if (value.value) {
        row[key] = 1
      }
    }
  })
}

function marker(plot: PlotDef, args: Arguments, value: Cell) {
  if (plot.kind === 'shape') {
    plot.shape = args.choice('style', 'shape.', shapes, 'circle')
  } else {
    plot.char = args.text('char', '★')
    if (Array.from(plot.char).length !== 1) {
      fail(args.get('char').at, 'INVALID_INPUT', 'Choose one character.')
    }
  }
  plot.location = args.choice('location', 'location.', locations, 'abovebar')
  if (value.type !== 'bool' || plot.location === 'absolute') {
    requireType(args.get('series').at, value, 'number')
  }
}

export class Outputs {
  private readonly ids = new Map<string, string>()

  has(name: string) {
    return signatures.has(name)
  }

  private id(args: Arguments, key: string) {
    const expr = args.get(key)
    const id = expr.kind === 'name' ? this.ids.get(expr.name) : undefined
    return id ?? fail(expr.at, 'TYPE_ERROR', 'Refer to a previously named plot or horizontal line.')
  }

  add(graph: Graph, call: Call, read: Read, assigned?: string) {
    const { plots } = graph.manifest
    const { at } = call
    const signature = signatures.get(call.name)
    if (!signature) {
      fail(at, 'TYPE_ERROR', 'Expected a visual output or signal.')
    }
    if (plots.length >= 32) {
      fail(at, 'LIMIT_EXCEEDED', 'Use at most 32 outputs.')
    }
    const [kind, order] = signature
    const args = new Arguments(call, order, ['key'])
    const key = args.key(assigned ?? `plot${plots.length + 1}`)
    if (plots.some((plot) => plot.key === key)) {
      fail(at, 'INVALID_INPUT', `Duplicate plot key ${key}.`)
    }
    if (assigned) {
      if (kind !== 'hline' && kind !== 'plot') {
        fail(at, 'TYPE_ERROR', 'Only plots and horizontal lines can be used in a fill.')
      }
      this.ids.set(assigned, key)
    }
    const label = args.text('title', kind === 'signal' ? undefined : key)
    const plot: PlotDef = { kind, key, label, style: { color: 'chart-2' } }
    const tint = args.fields.get('color')
    const dynamic = assignColor(tint?.at ?? at, plot, tint ? read(tint) : undefined)
    let value: Cell | undefined
    switch (kind) {
      case 'hline':
      case 'plot': {
        const expr = args.get(kind === 'hline' ? 'price' : 'series')
        value = read(expr)
        requireType(expr.at, value, 'number')
        plot.style.lineWidth = args.number('linewidth', read, kind === 'hline' ? 1 : 2, 1, 4, true)
        if (kind === 'hline') {
          plot.style.lineStyle = args.choice('linestyle', 'hline.style_', lineStyles, 'dashed')
          if (value.mode === 'literal' && !dynamic && Number.isFinite(value.value)) {
            plot.level = displayValue(expr.at, value.value)
          } else {
            plot.kind = 'plot'
          }
        } else {
          plot.style.plotStyle = args.choice('style', 'plot.style_', plotStyles, 'line')
        }
        break
      }
      case 'fill':
        plot.from = this.id(args, 'plot1')
        plot.to = this.id(args, 'plot2')
        break
      case 'char':
      case 'shape':
        value = read(args.get('series'))
        marker(plot, args, value)
        break
      case 'signal':
        value = read(args.get('condition'))
        requireType(args.get('condition').at, value, 'bool')
        break
      case 'bar':
      case 'background':
        args.get('color')
        break
    }
    plots.push(plot)
    emit(graph, at, plot, value, dynamic)
  }
}
