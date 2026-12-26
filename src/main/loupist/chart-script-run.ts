import { LoupistDomainError } from '../../shared/loupist/domain-error'
import type { ChartBar, ChartCommand } from '../../shared/rpc-contract/chart-params'
import type { ChartView } from '../../shared/chart'
import type { PlotRow, StudyInstance, StudyValue } from '../../shared/chart-compute/model'
import { createScriptKernel, scriptDiagnostic } from '../../shared/chart-script'
import type {
  ScriptManifest,
  ScriptResult,
  ScriptSummary
} from '../../shared/chart-script/contracts'
import { key, requireThat } from './contract'
import { signalRows, type SignalHistory } from './chart-signal-rows'
import { scriptHash, scriptRecord } from './chart-script-store'

export type Trial = Extract<ChartCommand, { action: 'script-test' | 'script-preview' }>
type Test = Extract<Trial, { action: 'script-test' }>

export function checkedScriptRows(study: StudyInstance, bars: ChartBar[] | SignalHistory) {
  const { source, versionHash } = scriptRecord(study)
  try {
    return Array.isArray(bars)
      ? createScriptKernel(source, study.params).reset(bars)
      : signalRows(study, bars, source, versionHash)
  } catch (error) {
    const { code, line, col, message } = scriptDiagnostic(error)
    throw new LoupistDomainError(`Invalid study: ${code} at ${line}:${col} · ${message}`)
  }
}

function summarize(manifest: ScriptManifest, bars: ChartBar[], rows: PlotRow[], tail: number) {
  const summary: ScriptSummary = { barCount: bars.length, plots: {} }
  const signals: NonNullable<ScriptResult['signals']> = []
  for (const { key, label, kind } of manifest.plots) {
    if (kind === 'fill') {
      continue
    }
    let min: number | undefined
    let max: number | undefined
    let naCount = 0
    const times: number[] = []
    for (const [i, row] of rows.entries()) {
      const value = row[key]
      if (value == null) {
        naCount++
        continue
      }
      min = Math.min(min ?? value, value)
      max = Math.max(max ?? value, value)
      if (kind === 'signal' && value) {
        times.push(bars[i].timestamp)
      }
    }
    if (kind === 'signal') {
      signals.push({
        key,
        title: label,
        count: times.length,
        lastAt: times.at(-1),
        timestamps: times.slice(-500)
      })
    }
    summary.plots[key] = { min, max, naCount, last: rows.at(-1)?.[key] }
  }
  const start = Math.max(0, bars.length - tail)
  return {
    summary,
    signals,
    tail: bars.slice(start).map(({ timestamp }, i) => ({ timestamp, plots: rows[start + i] }))
  }
}

function verify(
  test: Test,
  manifest: ScriptManifest,
  bars: ChartBar[],
  rows: PlotRow[]
): Partial<ScriptResult> {
  for (const [key, expected] of Object.entries(test.expected ?? {})) {
    const known = manifest.plots.some((p) => p.key === key && p.kind !== 'fill')
    if (!known || expected.length !== bars.length) {
      const message = known
        ? `Expected ${bars.length} values for ${key}, received ${expected.length}.`
        : `Unknown output ${key}. Choose a series from the script manifest.`
      return { ok: false, diagnostic: { code: 'INVALID_INPUT', line: 1, col: 1, message } }
    }
    for (const [index, value] of expected.entries()) {
      const actual = rows[index][key] ?? null
      if (
        value !== actual &&
        (value === null || actual === null || Math.abs(value - actual) > (test.tolerance ?? 0))
      ) {
        const timestamp = bars[index].timestamp
        return {
          ok: false,
          diagnostic: {
            code: 'TEST_MISMATCH',
            line: 1,
            col: 1,
            message: `${key} differs at ${timestamp}.`
          },
          mismatch: { key, timestamp, expected: value, actual }
        }
      }
    }
  }
  return {}
}

export function previewKey(
  scope: string,
  chart: ChartView,
  hash: string,
  params: Record<string, StudyValue>
) {
  return key(
    'chart-script-preview',
    scope,
    chart.objectRef.id,
    chart.tf,
    chart.revision,
    chart.layoutRevision,
    hash,
    params
  )
}

export function runTrial(
  scope: string,
  view: ChartView,
  source: string,
  trial: Trial
): ScriptResult {
  const test = trial.action === 'script-test' ? trial : undefined
  const bars = test?.bars?.slice() ?? view.bars
  requireThat(
    bars.length && bars.every((b, i) => !i || b.timestamp > bars[i - 1].timestamp),
    'Invalid study: supply ascending bars'
  )
  requireThat(test?.bars || !test?.updates, 'Invalid study: updates require fixture bars')
  const versionHash = scriptHash(source)
  try {
    const kernel = createScriptKernel(source, trial.params ?? {})
    const { manifest } = kernel
    const params = Object.fromEntries(
      manifest.inputs.map((def) => [def.key, trial.params?.[def.key] ?? def.default])
    )
    kernel.reset(bars)
    for (const bar of test?.updates ?? []) {
      kernel.update(bar)
      if (bar.timestamp === bars.at(-1)?.timestamp) {
        bars[bars.length - 1] = bar
      } else {
        bars.push(bar)
      }
    }
    if (test?.updates?.length) {
      const fresh = createScriptKernel(source, params).reset(bars)
      if (JSON.stringify(fresh) !== JSON.stringify(kernel.rows)) {
        return {
          ok: false,
          diagnostic: {
            code: 'REPLAY_MISMATCH',
            line: 1,
            col: 1,
            message: 'Streaming and full replay differ.'
          }
        }
      }
    }
    return {
      ok: true,
      manifest,
      versionHash,
      params,
      opsUsed: kernel.opsUsed,
      ...(!test?.bars
        ? {
            tf: view.tf,
            revision: view.revision,
            layoutRevision: view.layoutRevision,
            preview: previewKey(scope, view, versionHash, params)
          }
        : {}),
      ...summarize(manifest, bars, kernel.rows, trial.tail ?? 10),
      ...(test ? verify(test, manifest, bars, kernel.rows) : {})
    }
  } catch (error) {
    return { ok: false, versionHash, diagnostic: scriptDiagnostic(error) }
  }
}
