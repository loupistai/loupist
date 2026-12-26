import { isDeepStrictEqual } from 'node:util'
import type { StudyInstance } from '../../shared/chart-compute/model'
import { createScriptKernel, scriptDiagnostic } from '../../shared/chart-script'
import { BoundedMap } from '../../shared/collections/bounded-map'
import { maxBars, type ChartBar, type Timeframe } from '../../shared/rpc-contract/chart-params'

const stride = 5

export type SignalBars = { times: Float64Array; values: Float64Array }
export type SignalHistory = { scope: string; id: string; tf: Timeframe; bars: SignalBars }

// These arrays cross two worker boundaries. Missing values use the kernel's NaN representation.
export function signalBars(bars: ChartBar[]): SignalBars {
  const times = new Float64Array(bars.length)
  const values = new Float64Array(bars.length * stride)
  let index = 0
  for (const bar of bars) {
    const offset = stride * index
    times[index++] = bar.timestamp
    values[offset] = bar.open ?? Number.NaN
    values[offset + 1] = bar.high ?? Number.NaN
    values[offset + 2] = bar.low ?? Number.NaN
    values[offset + 3] = bar.close
    values[offset + 4] = bar.volume ?? Number.NaN
  }
  return { times, values }
}

function barAt({ times, values }: SignalBars, index: number): ChartBar {
  const offset = stride * index
  return {
    timestamp: times[index],
    open: values[offset],
    high: values[offset + 1],
    low: values[offset + 2],
    close: values[offset + 3],
    volume: values[offset + 4]
  }
}

type Checkpoint = {
  bars: SignalBars
  versionHash: string
  params: StudyInstance['params']
  kernel: ReturnType<typeof createScriptKernel>
}
const checkpoints = new BoundedMap<string, Checkpoint>({
  maxEntries: 4,
  maxBytes: 32 * 1024 * 1024,
  // Estimate retained row objects in addition to the exact numeric buffer sizes.
  sizeOf: ({ bars, kernel }) =>
    bars.times.byteLength +
    bars.values.byteLength +
    bars.times.length * (96 + kernel.manifest.plots.length * 32)
})

function samePrefix(before: Float64Array, after: Float64Array, count: number) {
  const bytes = count * Float64Array.BYTES_PER_ELEMENT
  return Buffer.from(before.buffer, before.byteOffset, bytes).equals(
    Buffer.from(after.buffer, after.byteOffset, bytes)
  )
}

function resume(prior: Checkpoint, bars: SignalBars) {
  const from = prior.bars.times.length - 1
  // A prepared snapshot can roll back. Neither cursor nor last timestamp proves prefix continuity.
  if (
    from < 0 ||
    bars.times.length > maxBars ||
    bars.times[from] !== prior.bars.times[from] ||
    !samePrefix(prior.bars.times, bars.times, from) ||
    !samePrefix(prior.bars.values, bars.values, from * stride)
  ) {
    return
  }
  try {
    for (let index = from; index < bars.times.length; index++) {
      prior.kernel.update(barAt(bars, index))
    }
    return prior.kernel
  } catch (error) {
    // A longer replay may have a larger total operation budget.
    if (scriptDiagnostic(error).code !== 'GAS_LIMIT') {
      throw error
    }
    return undefined
  }
}

export function signalRows(
  study: StudyInstance,
  { scope, id, tf, bars }: SignalHistory,
  source: string,
  versionHash: string
) {
  const key = JSON.stringify([scope, id, tf, study.id])
  const prior = checkpoints.get(key)
  checkpoints.delete(key)
  let kernel =
    prior?.versionHash === versionHash && isDeepStrictEqual(prior.params, study.params)
      ? resume(prior, bars)
      : undefined
  if (!kernel) {
    kernel = createScriptKernel(source, study.params)
    kernel.reset(Array.from(bars.times, (_, index) => barAt(bars, index)))
  }
  checkpoints.set(key, { kernel, versionHash, params: { ...study.params }, bars })
  return kernel.rows
}
