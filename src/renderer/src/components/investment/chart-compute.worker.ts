import { serveChartWorker } from './chart-worker-pool'
import { TaKernel } from '../../../../shared/chart-compute/ta-kernel'
import type { StudyInstance, PlotRow } from '../../../../shared/chart-compute/model'
import { createScriptKernel, scriptDiagnostic } from '../../../../shared/chart-script'
import type { ScriptDiagnostic } from '../../../../shared/chart-script/contracts'
import type { ChartBar } from '../../../../shared/rpc-contract/chart-params'

export type StudyRequest = {
  roll?: { drop: number; from: number; first?: ChartBar }
  reset: boolean
  bars: ChartBar[]
  added: StudyInstance[]
  removed: string[]
}
export type StudyErrors = Record<string, ScriptDiagnostic>
export type StudyReply = {
  replacements: Record<string, PlotRow[]>
  patches: Record<string, { index: number; row: PlotRow }[]>
  errors: StudyErrors
}

type Job = {
  study: StudyInstance
  kernel?: Pick<TaKernel, 'reset' | 'update' | 'rows'> & { readonly retryTimestamp?: number }
  offset?: number
  error?: ScriptDiagnostic
}

type StudyState = { bars: ChartBar[]; jobs: Map<string, Job> }

function createKernel(study: StudyInstance) {
  if (study.origin.kind === 'builtin') {
    return new TaKernel(study, { projectForward: true })
  }
  if (!study.origin.source) {
    throw new Error('Chart Script source is unavailable.')
  }
  return createScriptKernel(study.origin.source, study.params)
}

function rebase(job: Job, roll: NonNullable<StudyRequest['roll']>, bars: ChartBar[]) {
  const { study, kernel } = job
  if (!kernel || job.error || study.origin.kind !== 'builtin' || study.params.offset) {
    return
  }
  const { type } = study.origin
  if (!['SMA', 'WMA', 'VOL', 'ROC', 'MOM'].includes(type)) {
    return
  }
  const window =
    1 +
    Math.max(
      ...[study.params.length, study.params.length2, study.params.length3].map((n) =>
        Number(n ?? 0)
      )
    )
  if (!Number.isSafeInteger(window) || window < 2 || roll.from <= 2 * window) {
    return
  }
  // Only finite windows can be reseeded at the two changed ends.
  const head = createKernel(study).reset(bars.slice(0, window))
  job.offset = roll.from - window
  const end = kernel.reset(bars.slice(job.offset))
  return [
    ...head.map((row, index) => ({ row, index })),
    ...end.slice(window).map((row, i) => ({ row, index: i + roll.from }))
  ]
}

function compute(state: StudyState, data: StudyRequest): StudyReply {
  if (data.reset && !data.roll) {
    state.bars = data.bars
  }
  const { bars, jobs } = state
  for (const id of data.removed) {
    jobs.delete(id)
  }
  for (const study of data.added) {
    jobs.set(study.id, { study })
  }
  if (data.roll) {
    // History-sensitive kernels (including bar_index) must match a fresh calculation.
    bars.splice(0, data.roll.drop)
    bars.length = data.roll.from
    bars.push(...data.bars)
    if (data.roll.first) {
      bars[0] = data.roll.first
    }
  } else if (!data.reset) {
    for (const bar of data.bars) {
      if (bars.at(-1)?.timestamp === bar.timestamp) {
        bars[bars.length - 1] = bar
      } else {
        bars.push(bar)
      }
    }
  }
  const result: StudyReply = { replacements: {}, patches: {}, errors: {} }
  for (const [id, job] of jobs) {
    // Only the provisional row can recover without a full history reset.
    if (
      job.error &&
      !data.reset &&
      (!data.bars.length || job.kernel?.retryTimestamp !== data.bars[0].timestamp)
    ) {
      result.errors[id] = job.error
      continue
    }
    try {
      const rebased = data.roll && rebase(job, data.roll, bars)
      if (rebased) {
        result.patches[id] = rebased
      } else if (data.reset || !job.kernel) {
        job.offset = 0
        job.kernel ??= createKernel(job.study)
        result.replacements[id] = job.kernel.reset(bars)
      } else if (data.bars.length) {
        result.patches[id] = []
        for (const bar of data.bars) {
          for (const { index, row } of job.kernel.update(bar)) {
            result.patches[id].push({ index: index + (job.offset ?? 0), row })
          }
        }
      }
      job.error = undefined
    } catch (error) {
      if (job.study.origin.kind !== 'script') {
        throw error
      }
      const diagnostic = scriptDiagnostic(error)
      job.error = diagnostic
      result.errors[id] = diagnostic
      if (
        job.kernel?.retryTimestamp === undefined ||
        job.kernel.retryTimestamp !== bars.at(-1)?.timestamp
      ) {
        job.kernel = undefined
        delete result.patches[id]
        result.replacements[id] = []
      } else if (!result.patches[id]) {
        result.replacements[id] = job.kernel.rows
      }
    }
  }
  return result
}

serveChartWorker<StudyRequest, StudyReply>(() => {
  const state: StudyState = { bars: [], jobs: new Map() }
  return (data) => compute(state, data)
})
