import type { InputDef, StudyValue } from '../chart-compute/model'
import { Arguments, type Read } from './arguments'
import { fail, unsupported, type Position } from './diagnostic'
import type { Cell, Graph } from './graph'
import { prices } from './language'
import type { Call } from './parser'

const maxValue = 1_000_000_000_000
export function decodeColor(hex: string) {
  return Number.parseInt(hex.slice(1) + (hex.length === 7 ? 'ff' : ''), 16)
}

export function rgb(value: number) {
  return `#${(value >>> 8).toString(16).padStart(6, '0')}`
}

function numberInput(def: InputDef, args: Arguments, read: Read) {
  const integer = def.type === 'int'
  const number = (key: string, fallback: number) =>
    args.number(key, read, fallback, -maxValue, maxValue, integer)
  for (const key of ['min', 'max']) {
    if (args.fields.has(key) && args.fields.has(`${key}val`)) {
      fail(args.call.at, 'INVALID_INPUT', `Specify ${key} only once.`)
    }
  }
  def.min = number(args.fields.has('min') ? 'min' : 'minval', -maxValue)
  def.max = number(args.fields.has('max') ? 'max' : 'maxval', maxValue)
  def.step = number('step', integer ? 1 : 0.1)
  if (def.min > def.max || def.step <= 0) {
    fail(args.call.at, 'INVALID_INPUT', 'Check the input range and use a positive step.')
  }
  def.default = number('defval', 0)
}

function stringInput(def: InputDef, args: Arguments) {
  def.default = args.text('defval', undefined, 64)
  const options = args.fields.get('options')
  if (options) {
    if (options.kind !== 'list' || !options.items.length || options.items.length > 128) {
      fail(options.at, 'INVALID_INPUT', 'Provide 1 to 128 text choices in brackets.')
    }
    const values = new Set<string>()
    for (const item of options.items) {
      const { text, kind } = item.at
      if (
        item.kind !== 'literal' ||
        kind !== 'string' ||
        !text.trim() ||
        text.length > 64 ||
        values.has(text)
      ) {
        fail(item.at, 'INVALID_INPUT', 'Use unique quoted choices with 1 to 64 characters.')
      }
      values.add(text)
    }
    def.options = [...values]
  }
}

function resolve(graph: Graph, at: Position, def: InputDef, value: StudyValue): Cell {
  switch (def.type) {
    case 'int':
    case 'float':
      if (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= (def.min ?? -maxValue) &&
        value <= (def.max ?? maxValue) &&
        (def.type === 'float' || Number.isInteger(value))
      ) {
        return { mode: 'input', type: 'number', value }
      }
      break
    case 'bool':
      if (typeof value === 'boolean') {
        return { mode: 'input', type: 'bool', value: Number(value) }
      }
      break
    case 'string':
      if (
        typeof value === 'string' &&
        value.length <= 64 &&
        (!def.options || def.options.includes(value))
      ) {
        return { ...graph.string(value), mode: 'input' }
      }
      break
    case 'source':
      if (typeof value === 'string' && prices.includes(value)) {
        return graph.source(value)
      }
      break
    case 'color':
      if (typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)) {
        return { mode: 'input', type: 'color', value: decodeColor(value) }
      }
  }
  return fail(at, 'INVALID_INPUT', `Check the value of ${def.key} against its ${def.type} setting.`)
}

export function input(graph: Graph, call: Call, name: string, read: Read): Cell {
  const { inputs } = graph.manifest
  const type = call.name.slice('input.'.length)
  if (
    type !== 'int' &&
    type !== 'float' &&
    type !== 'bool' &&
    type !== 'string' &&
    type !== 'color' &&
    type !== 'source'
  ) {
    unsupported(call.at, call.name)
  }
  const numeric = type === 'int' || type === 'float'
  const order = ['defval', 'title']
  const extras = ['key', 'group', 'tooltip']
  if (numeric) {
    order.push('minval', 'maxval', 'step')
    extras.push('min', 'max')
  } else if (type === 'string') {
    order.push('options')
  }
  const args = new Arguments(call, order, extras)
  const key = args.key(name)
  if (inputs.length >= 64) {
    fail(call.at, 'LIMIT_EXCEEDED', 'Use at most 64 inputs.')
  }
  if (inputs.some((d) => d.key === key)) {
    fail(call.at, 'INVALID_INPUT', `Duplicate input key ${key}.`)
  }
  const def: InputDef = { key, type, label: args.text('title', key), default: 0 }
  if (args.fields.has('group')) {
    def.group = args.text('group')
  }
  if (args.fields.has('tooltip')) {
    def.tooltip = args.text('tooltip', undefined, 1024)
  }
  const expr = args.get('defval')
  switch (type) {
    case 'int':
    case 'float':
      numberInput(def, args, read)
      break
    case 'bool':
      def.default = args.bool('defval', false)
      break
    case 'source':
      def.default = expr.kind === 'name' ? expr.name : args.text('defval')
      def.options = prices
      break
    case 'string':
      stringInput(def, args)
      break
    case 'color': {
      const color = read(expr)
      if (color.type !== 'color' || color.mode !== 'literal' || (color.value & 255) !== 255) {
        fail(expr.at, 'INVALID_INPUT', 'Choose a constant opaque color.')
      }
      def.default = rgb(color.value)
    }
  }
  inputs.push(def)
  const defaultValue = resolve(graph, expr.at, def, def.default)
  return Object.hasOwn(graph.params, key)
    ? resolve(graph, call.at, def, graph.params[key])
    : defaultValue
}
