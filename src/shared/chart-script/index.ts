import type { PlotRow, StudyValue } from '../chart-compute/model'
import { maxBars, type ChartBar } from '../rpc-contract/chart-params'
import { build } from './compiler'
import { fail, start } from './diagnostic'

export { scriptDiagnostic } from './diagnostic'
export type { ScriptDiagnostic, ScriptManifest } from './contracts'

export function compileScript(source: string, params: Record<string, StudyValue> = {}) {
  const { manifest } = build(source, params)
  return { manifest }
}

function checkBar(bar: ChartBar, previous?: ChartBar) {
  if (
    !Number.isSafeInteger(bar.timestamp) ||
    !Number.isFinite(bar.close) ||
    (previous && bar.timestamp <= previous.timestamp)
  ) {
    fail(start, 'INVALID_INPUT', 'Use finite closes and strictly increasing bar timestamps.')
  }
}

export function createScriptKernel(source: string, params: Record<string, StudyValue> = {}) {
  const inputs = { ...params }
  let graph = build(source, inputs)
  let last: ChartBar | undefined
  let rows: PlotRow[] = []
  let valid = true
  let retryTimestamp: number | undefined

  // The open bar never commits, so a correction can reuse the preceding checkpoint.
  function preview(bar: ChartBar, index: number) {
    retryTimestamp = bar.timestamp
    last = undefined
    rows.length = index
    const row = graph.sample(bar, index, false)
    last = { ...bar }
    rows[index] = row
    retryTimestamp = undefined
    valid = true
    return row
  }

  return {
    get retryTimestamp() {
      return retryTimestamp
    },
    get rows() {
      return rows
    },
    get manifest() {
      return graph.manifest
    },
    get opsUsed() {
      return graph.opsUsed
    },
    reset(bars: readonly ChartBar[]) {
      if (bars.length > maxBars) {
        fail(start, 'LIMIT_EXCEEDED', `Use at most ${maxBars} bars.`)
      }
      if (last || !valid) {
        graph = build(source, inputs)
      }
      valid = false
      retryTimestamp = undefined
      graph.historySize = bars.length
      rows = []
      last = undefined
      for (const [index, bar] of bars.entries()) {
        checkBar(bar, last)
        if (index === bars.length - 1) {
          preview(bar, index)
        } else {
          rows.push(graph.sample(bar, index, true))
          last = bar
        }
      }
      valid = true
      return rows
    },
    update(bar: ChartBar) {
      if (!valid && retryTimestamp !== bar.timestamp) {
        fail(start, 'RUNTIME_ERROR', 'Reset the study after a failed run.')
      }
      const append = bar.timestamp !== last?.timestamp
      const index = rows.length - (append ? 0 : 1)
      if (index >= maxBars) {
        fail(start, 'LIMIT_EXCEEDED', `Use at most ${maxBars} bars.`)
      }
      checkBar(bar, append ? last : undefined)
      valid = false
      if (append && last) {
        graph.sample(last, index - 1, true)
      }
      return [{ index, row: preview(bar, index) }]
    }
  }
}
