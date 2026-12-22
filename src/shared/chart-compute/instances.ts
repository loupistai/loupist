import { LoupistDomainError } from '../loupist/domain-error'
import { z } from 'zod'
import { ScriptOriginSchema } from '../chart-script/schema'
import type { ScriptOrigin } from '../chart-script/contracts'
import type { ChartCoverage } from '../chart'
import {
  StudyPatchSchema,
  maxChartStudies,
  studies,
  type Timeframe
} from '../rpc-contract/chart-params'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { studySpec, plotStyle } from './catalog'
import {
  averageType,
  type AverageType,
  builtinStudies,
  type InputDef,
  type PlotDef,
  type StudyInstance,
  type StudyPatch,
  type StudyValue
} from './model'

function requireStudy(ok: unknown, message: string): asserts ok {
  if (!ok) {
    throw new LoupistDomainError(`Invalid study: ${message}`)
  }
}

function checkInput(def: InputDef, value: StudyValue) {
  if (def.type === 'int' || def.type === 'float') {
    const format = def.type === 'int' ? 'an integer' : 'a number'
    requireStudy(
      typeof value === 'number' &&
        Number.isFinite(value) &&
        (def.type !== 'int' || Number.isInteger(value)) &&
        (def.min === undefined || value >= def.min) &&
        (def.max === undefined || value <= def.max),
      `${def.key} must be ${format} from ${def.min} to ${def.max}`
    )
  } else if (def.type === 'bool') {
    requireStudy(typeof value === 'boolean', `${def.key} must be a boolean`)
  } else if (def.type === 'color') {
    requireStudy(
      typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value),
      `${def.key} must be #RRGGBB`
    )
  } else if (def.type === 'string' && !def.options) {
    requireStudy(typeof value === 'string' && value.length <= 64, `${def.key} must be text`)
  } else {
    requireStudy(
      typeof value === 'string' && def.options?.includes(value),
      `${def.key} must be one of ${def.options?.join(', ')}`
    )
  }
}

function applyPatch(
  instance: StudyInstance,
  spec: ReturnType<typeof instanceSpec>,
  patch: StudyPatch
): StudyInstance {
  const params = { ...instance.params, ...patch.params }
  for (const def of spec.inputs) {
    checkInput(def, params[def.key])
  }
  requireStudy(Object.keys(params).length === spec.inputs.length, 'unknown input')
  if ('fast' in params && 'slow' in params && instance.origin.kind === 'builtin') {
    requireStudy(params.fast < params.slow, 'fast must be less than slow')
  }
  if (spec.type === 'PSAR') {
    requireStudy(params.start <= params.maximum, 'start must not exceed maximum')
  }
  const styles: StudyInstance['styles'] = patch.replaceStyles ? {} : { ...instance.styles }
  for (const [key, style] of Object.entries(patch.styles ?? {})) {
    const plot = spec.plots.find((p) => p.key === key)
    requireStudy(plot, 'unknown plot')
    requireStudy(
      style.downColor === undefined || plot.coloring,
      'downColor requires a directional plot'
    )
    styles[key] = { ...styles[key], ...style }
  }
  const { label: lastLabel, timeframes: lastFrames, ...base } = instance
  const label = patch.label ?? lastLabel
  const timeframes = patch.timeframes ?? lastFrames
  requireStudy(!timeframes || new Set(timeframes).size === timeframes.length, 'repeated timeframe')
  return {
    ...base,
    params,
    styles,
    visible: patch.visible ?? instance.visible,
    ...(label ? { label } : {}),
    ...(timeframes?.length ? { timeframes } : {})
  }
}

export function instanceSpec({ origin }: Pick<StudyInstance, 'origin'>) {
  return origin.kind === 'script'
    ? { ...origin.manifest, type: origin.type }
    : studySpec(origin.type)
}

export function changeAverage(instance: StudyInstance, type: AverageType): StudyInstance {
  const prior = averageType(instance.origin.type)
  requireStudy(prior && averageType(type), 'expected a moving average')
  if (prior === type) {
    return instance
  }
  requireStudy(!instance.params.length2 && !instance.params.length3, 'disable extra lines first')
  const next = createStudy(type, instance.id, instance.author)
  const { length, source, offset } = instance.params
  const style = instance.styles[prior.toLowerCase()]
  return {
    ...instance,
    origin: next.origin,
    params: { ...next.params, length, source, offset },
    styles: style ? { [type.toLowerCase()]: style } : {}
  }
}

export function patchStudy(
  instance: StudyInstance,
  patch: StudyPatch,
  method?: AverageType
): StudyInstance {
  const parsed = StudyPatchSchema.safeParse(patch)
  requireStudy(parsed.success, 'check the label, input, style and timeframe settings')
  const target = method ? changeAverage(instance, method) : instance
  return applyPatch(target, instanceSpec(target), parsed.data)
}

export function createStudy(
  type: string | ScriptOrigin,
  id: string,
  author: StudyInstance['author'],
  patch?: StudyPatch
): StudyInstance {
  const origin =
    typeof type === 'string'
      ? { kind: 'builtin' as const, type: studySpec(type).type, version: 1 as const }
      : type
  const spec = instanceSpec({ origin })
  const instance: StudyInstance = {
    id,
    author,
    adoptedByUser: author === 'user',
    origin,
    paneId: spec.overlay ? 'candle_pane' : `study-${id}`,
    params: Object.fromEntries(spec.inputs.map((def) => [def.key, def.default])),
    styles: {},
    visible: true
  }
  return patch ? patchStudy(instance, patch) : instance
}

function migrated(name: (typeof studies)[number], id: string) {
  const legacy = createStudy(name, id, 'legacy')
  switch (name) {
    case 'EMA':
      return patchStudy(legacy, { params: { length: 6, length2: 12, length3: 20, seed: 'SMA' } })
    case 'VOL':
      return patchStudy(legacy, { params: { length: 5, length2: 10, length3: 20 } })
    case 'MACD':
      return patchStudy(legacy, { params: { seed: 'SMA', doubleHistogram: true } })
    case 'MA':
    case 'RSI':
    case 'BOLL':
    case 'KDJ':
      return legacy
  }
}

const persisted = lazyZodSchema(() =>
  z
    .array(
      z.union([
        z.enum(studies),
        StudyPatchSchema.required({ params: true, styles: true, visible: true }).extend({
          id: z
            .string()
            .regex(/^[a-zA-Z0-9_-]{1,120}$/)
            .refine((id) => !Object.hasOwn(Object.prototype, id)),
          origin: z.union([
            ScriptOriginSchema,
            z.strictObject({
              kind: z.literal('builtin'),
              type: z.enum(builtinStudies),
              version: z.literal(1)
            })
          ]),
          paneId: z.string().max(128),
          author: z.enum(['user', 'agent', 'legacy']),
          adoptedByUser: z.boolean()
        })
      ])
    )
    .max(maxChartStudies)
)

export function savedStudies(input: unknown): StudyInstance[] {
  requireStudy(
    Array.isArray(input) && input.every((item) => typeof item === 'object'),
    'invalid saved study'
  )
  return normalizeStudies(input)
}

export function normalizeStudies(input: unknown): StudyInstance[] {
  const result = persisted.safeParse(input)
  requireStudy(result.success, 'unsupported saved settings or version')
  const ids = new Set<string>()
  return result.data.map((item, i) => {
    if (typeof item === 'string') {
      const key = `legacy-${item}`
      const id = ids.has(key) ? `${key}-${i}` : key
      requireStudy(!ids.has(id), 'duplicate instance')
      ids.add(id)
      return migrated(item, id)
    }
    const { id, author, origin, adoptedByUser, paneId, ...patch } = item
    requireStudy(!ids.has(id), 'duplicate instance')
    ids.add(id)
    const instance = createStudy(origin.kind === 'script' ? origin : origin.type, id, author)
    requireStudy(instance.paneId === paneId, 'invalid pane')
    return applyPatch({ ...instance, adoptedByUser }, instanceSpec(instance), patch)
  })
}

export function supportsStudy(instance: StudyInstance, coverage: ChartCoverage): boolean {
  if (instance.origin.kind === 'script') {
    // Scripts handle sparse data explicitly with na and nz.
    return true
  }
  const spec = studySpec(instance.origin.type)
  const source = instance.params.source
  const candles =
    spec.candles || (source !== undefined && source !== 'close' && source !== 'volume')
  const volume = spec.volume || source === 'volume'
  return (!candles || coverage.candles) && (!volume || coverage.volume)
}

export function activePlots(instance: StudyInstance): PlotDef[] {
  const { type } = instance.origin
  const p = instance.params
  return instanceSpec(instance).plots.filter(({ key }) => {
    if (type === 'EMA' || type === 'VOL') {
      if (key === 'ma1') {
        return p.length !== 0
      }
      if (key === 'ma2' || key === 'ema2') {
        return p.length2 !== 0
      }
      if (key === 'ma3' || key === 'ema3') {
        return p.length3 !== 0
      }
    }
    if ((type === 'OBV' || type === 'RSI') && key === 'signal') {
      return p.smoothing !== 0
    }
    if (type === 'PIVOT_POINTS' && key !== 'pivot') {
      return Number(key.at(-1)) <= (p.method === 'Fibonacci' ? 3 : p.method === 'Woodie' ? 4 : 5)
    }
    if (type === 'VWAP' && key !== 'vwap') {
      return Number(key.at(-1)) <= Number(p.bands)
    }
    return true
  })
}

export function visibleValuePlots(study: StudyInstance) {
  const plots = activePlots(study)
  const enabled = (plot: PlotDef) => {
    const style = plotStyle(study, plot)
    return style.visible && style.opacity > 0
  }
  if (study.origin.kind === 'script') {
    const visible = plots.filter((plot) => plot.kind !== 'fill' && enabled(plot))
    const values = visible.filter((plot) => plot.kind === 'plot' || plot.kind === 'signal')
    if (visible.length) {
      return values.length ? values : visible
    }
  }
  const lines = plots.filter((plot) => plot.kind === 'plot' && enabled(plot))
  if (lines.length) {
    return lines
  }
  const fills = plots.filter((plot) => plot.kind === 'fill' && enabled(plot))
  return plots.filter(
    (plot) =>
      (plot.kind === 'plot' || plot.kind === 'hline') &&
      fills.some((fill) => fill.from === plot.key || fill.to === plot.key)
  )
}

export function hasVisiblePlots(study: StudyInstance) {
  return visibleValuePlots(study).length > 0
}

export function studyVisible(study: StudyInstance, tf: Timeframe) {
  return study.visible && (!study.timeframes?.length || study.timeframes.includes(tf))
}
