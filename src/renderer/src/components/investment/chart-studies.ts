import { barIndex } from './use-chart-selection'
import { useLayoutEffect, useState } from 'react'
import { createStore } from 'zustand/vanilla'
import type { Translate } from '@/i18n/use-translate'
import type { ChartCoverage, ChartView } from '../../../../shared/chart'
import {
  createStudy,
  plotStyle,
  instanceSpec,
  studySpec,
  supportsStudy,
  type InputDef,
  type StudyValue,
  type StudyInstance,
  type StudyPatch
} from '../../../../shared/chart-compute'
import type { ChartCommand } from '../../../../shared/rpc-contract/chart-params'
import type { StudyErrors } from './chart-compute.worker'
import type { StudyValues } from './chart-viewport'
import type { useChart } from './use-chart'

export type RunChart = ReturnType<typeof useChart>['run']

type Readout = {
  bars?: ChartView['bars']
  index: number
  timestamp?: number
  rows: StudyValues
  errors: StudyErrors
}

// Crosshair updates only notify the value labels, not the chart or its toolbar.
export function useChartReadout(data?: ChartView) {
  const [store] = useState(() => createStore<Readout>(() => ({ index: -1, rows: {}, errors: {} })))
  const bars = data?.bars
  useLayoutEffect(() => {
    const { index, timestamp } = store.getState()
    if (timestamp === undefined || bars?.[index]?.timestamp === timestamp) {
      store.setState({ bars })
      return
    }
    // A rolling feed can drop the first bar while the data window holds its last hover.
    const next =
      bars?.[index - 1]?.timestamp === timestamp ? index - 1 : barIndex(bars ?? [], timestamp)
    store.setState({ bars, index: next, timestamp: bars?.[next]?.timestamp })
  }, [bars, store])
  return {
    store,
    hover: (index: number) => {
      const timestamp = bars?.[index]?.timestamp
      if (timestamp !== store.getState().timestamp) {
        store.setState({ index: timestamp === undefined ? -1 : index, timestamp })
      }
    },
    receive: (rows: StudyValues, errors: StudyErrors) => store.setState({ rows, errors })
  }
}
export type ChartReadout = ReturnType<typeof useChartReadout>

export function studyName(t: Translate, spec: ReturnType<typeof instanceSpec>) {
  if (spec.type === 'SCRIPT') {
    return spec.name
  }
  return t(`investment.study.names.${spec.type}`, spec.name)
}

export function fieldLabel(t: Translate, label: string) {
  return t(`investment.study.fields.${label.replaceAll(/[^a-zA-Z0-9]/g, '')}`, label)
}

export function studySummary(study: StudyInstance) {
  return studyDisplayName(study)
}
export function studyDisplayName(study: StudyInstance, t?: Translate) {
  const { params, origin, label } = study
  const values = instanceSpec(study)
    .inputs.filter((def) =>
      def.type === 'int' || def.type === 'float'
        ? params[def.key] !== 0
        : def.type === 'source' && params[def.key] !== 'close'
    )
    .map(({ key, type }) =>
      type === 'source' && t ? fieldLabel(t, String(params[key])) : params[key]
    )
  if (origin.kind === 'script') {
    return [label || origin.manifest.shortTitle || origin.manifest.name, values.join(' · ')]
      .filter(Boolean)
      .join('  ')
  }
  if (params.seed === 'SMA') {
    values.push('SMA')
  }
  if (params.doubleHistogram === true) {
    values.push('×2')
  }
  return [label, origin.type.replaceAll('_', ' '), values.join(' · ')].filter(Boolean).join('  ')
}

export function invalidNumber(def: InputDef, value: StudyValue) {
  return (
    (def.type === 'int' || def.type === 'float') &&
    (typeof value !== 'number' ||
      !Number.isFinite(value) ||
      (def.type === 'int' && !Number.isInteger(value)) ||
      (def.min != null && value < def.min) ||
      (def.max != null && value > def.max))
  )
}

export function invalidSettings(t: Translate, study: StudyInstance) {
  const { params, origin } = study
  const field = instanceSpec(study).inputs.find((def) => invalidNumber(def, params[def.key]))
  if (field) {
    const options = {
      label: origin.kind === 'script' ? field.label : fieldLabel(t, field.label),
      min: field.min,
      max: field.max
    }
    return field.type === 'int'
      ? t(
          'investment.study.integerRange',
          '{{label}} must be a whole number from {{min}} to {{max}}.',
          options
        )
      : t('investment.study.range', '{{label}} must be between {{min}} and {{max}}.', options)
  }
  if (
    origin.kind === 'builtin' &&
    'fast' in params &&
    'slow' in params &&
    params.fast >= params.slow
  ) {
    return t('investment.study.fastSlow', 'Fast length must be less than slow length.')
  }
  if (origin.type === 'PSAR' && params.start > params.maximum) {
    return t('investment.study.startMax', 'Start cannot exceed maximum.')
  }
  return t('investment.study.invalid', 'Check the indicator name and inputs.')
}

export function studyUnavailable(t: Translate, study: StudyInstance, coverage: ChartCoverage) {
  if (supportsStudy(study, coverage)) {
    return undefined
  }
  return !coverage.volume &&
    ((study.origin.kind === 'builtin' && studySpec(study.origin.type).volume) ||
      study.params.source === 'volume')
    ? t('investment.study.needsVolume', 'Needs volume on every bar')
    : t('investment.study.needsCandles', 'Needs open, high and low on every bar')
}

export { hasVisiblePlots, studyVisible } from '../../../../shared/chart-compute'

export function studySettings({
  origin,
  label,
  params,
  styles,
  visible,
  timeframes
}: StudyInstance): StudyPatch {
  return {
    label: label ?? '',
    params,
    styles,
    visible,
    timeframes: timeframes ?? [],
    ...(origin.kind === 'script' ? { replaceStyles: true } : {})
  }
}

export function duplicateStudy(study: StudyInstance, layoutRevision: number): ChartCommand {
  const { origin } = study
  const options = { patch: studySettings(study), layoutRevision }
  return origin.kind === 'script'
    ? {
        action: 'script-attach',
        slug: origin.slug,
        copyId: study.id,
        expectedHash: origin.versionHash,
        ...options
      }
    : { action: 'study-add', type: origin.type, ...options }
}

export function defaultSettings(study: StudyInstance): StudyPatch {
  if (study.origin.kind === 'script') {
    return studySettings(createStudy(study.origin, study.id, study.author))
  }
  const { type } = study.origin
  const defaults = createStudy(type, study.id, study.author)
  return {
    ...studySettings(defaults),
    styles: Object.fromEntries(
      studySpec(type).plots.map((plot) => [plot.key, plotStyle(defaults, plot)])
    )
  }
}
