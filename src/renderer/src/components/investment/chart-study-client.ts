import type { ChartView } from '../../../../shared/chart'
import { plainChartBars } from '../../../../shared/chart-buffer'
import type { StudyInstance } from '../../../../shared/chart-compute'
import { barChange, studyKey, type BarChange, type StudyValues } from './chart-viewport'
import type { StudyErrors, StudyReply, StudyRequest } from './chart-compute.worker'
import { chartWorkerPool } from './chart-worker-pool'

const spawn = () =>
  new Worker(new URL('./chart-compute.worker.ts', import.meta.url), { type: 'module' })
const openStudies = chartWorkerPool<StudyRequest, StudyReply>(spawn)
const openScripts = chartWorkerPool<StudyRequest, StudyReply>(spawn, 30_000)

type Frame = {
  data: ChartView
  studies: StudyInstance[]
  keys: Map<string, string>
}
const empty: StudyValues = {}
const noErrors: StudyErrors = {}

class StudyWorker {
  private worker?: ReturnType<typeof openStudies>
  private failed = false
  private ready?: Frame
  private active?: Frame
  private pending?: Frame
  private rows: StudyValues = empty
  private errors: StudyErrors = noErrors
  private suspended = new Map<string, string>()

  constructor(
    private readonly open: typeof openStudies,
    private readonly show: (rows: StudyValues, pending: boolean, errors: StudyErrors) => void,
    private readonly fail: () => void
  ) {}

  update(data: ChartView, change: BarChange, studies: StudyInstance[], pinned: boolean) {
    if (pinned || data.studyValues || data.studyErrors || !studies.length) {
      if (this.worker) {
        this.stop()
      }
      const frozen = data.studyValues ?? empty
      const errors = data.studyErrors ?? noErrors
      if (
        this.rows !== frozen ||
        this.errors !== errors ||
        change === 'reset' ||
        this.suspended.size
      ) {
        this.rows = frozen
        this.errors = errors
        this.suspended.clear()
        this.show(frozen, false, this.errors)
      }
      return
    }
    if (this.failed) {
      return
    }
    const keys = new Map(studies.map((s) => [s.id, studyKey(s)]))
    const previous = this.suspended.size
    for (const [id, key] of this.suspended) {
      if (keys.get(id) !== key) {
        this.suspended.delete(id)
      } else {
        keys.delete(id)
      }
    }
    if (!keys.size) {
      this.stop()
      this.rows = empty
      this.errors = noErrors
      this.display(empty, false, this.errors)
      return
    }
    const last = this.pending ?? this.active ?? this.ready
    if (
      change === 'same' &&
      previous === this.suspended.size &&
      last?.keys.size === keys.size &&
      Array.from(keys).every(([id, key]) => last.keys.get(id) === key)
    ) {
      return
    }
    this.schedule({ data, studies, keys })
  }

  private display(rows: StudyValues, pending: boolean, errors: StudyErrors) {
    // Keep checkpoint rows private until a corrected tail succeeds.
    if (Object.keys(errors).length) {
      rows = { ...rows }
      for (const id of Object.keys(errors)) {
        rows[id] = []
      }
    }
    if (!this.suspended.size) {
      this.show(rows, pending, errors)
      return
    }
    const diagnostics = { ...errors }
    for (const id of this.suspended.keys()) {
      diagnostics[id] = {
        code: 'WORKER_STOPPED',
        line: 1,
        col: 1,
        message: 'Chart Script stopped. Edit the script or its inputs to retry.'
      }
    }
    this.show(rows, pending, diagnostics)
  }

  private schedule(frame: Frame) {
    const { data, keys } = frame
    const studies = frame.studies.filter((s) => keys.has(s.id))
    const change = barChange(this.ready?.data, data)
    const roll =
      data.roll && data.roll.baseRevision === this.ready?.data.revision ? data.roll : undefined
    const previous = this.ready?.keys ?? new Map<string, string>()
    const added = studies.filter((s) => previous.get(s.id) !== keys.get(s.id))
    const removed = Array.from(previous.keys()).filter((id) => !keys.has(id))

    if (!this.active && change === 'same' && !added.length && !removed.length) {
      this.display(this.rows, false, this.errors)
      return
    }
    const available: StudyValues = {}
    const errors: StudyErrors = {}
    if (change !== 'reset') {
      for (const study of studies) {
        if (previous.get(study.id) !== keys.get(study.id)) {
          continue
        }
        const rows = this.rows[study.id]
        available[study.id] = rows
        if (this.errors[study.id]) {
          errors[study.id] = this.errors[study.id]
        }
      }
    }
    if ((!roll && change === 'reset') || added.length || removed.length) {
      this.display(available, true, errors)
    }
    // Keep only one in-flight request and the newest desired view during bursts.
    if (this.active) {
      this.pending = frame
      return
    }
    this.active = frame
    const request: StudyRequest = {
      roll,
      reset: !!roll || change === 'reset',
      bars: roll
        ? data.bars.slice(roll.from)
        : change === 'reset'
          ? plainChartBars(data.bars)
          : typeof change === 'number'
            ? data.bars.slice(change)
            : [],
      added,
      removed
    }
    this.worker ??= this.open((failed) => {
      if (failed) {
        this.error()
        return
      }
      const desired = this.pending ?? this.active ?? this.ready
      this.stop()
      if (desired) {
        this.update(desired.data, 'reset', desired.studies, false)
      }
    })
    this.worker.send(request, (reply) => this.receive(reply))
  }

  private receive({ replacements, patches, errors }: StudyReply) {
    if (!this.active) {
      return
    }
    const next: StudyValues = {}
    for (const id of this.active.keys.keys()) {
      const rows = replacements[id] ?? this.rows[id]
      const roll = this.active.data.roll
      if (!replacements[id] && roll && roll.baseRevision === this.ready?.data.revision) {
        rows.splice(0, roll.drop)
      }
      for (const { index, row } of patches[id] ?? []) {
        rows[index] = row
      }
      next[id] = rows
    }
    this.rows = next
    this.errors = errors
    this.ready = this.active
    this.active = undefined
    if (this.pending) {
      const frame = this.pending
      this.pending = undefined
      this.schedule(frame)
    } else {
      this.display(next, false, errors)
    }
  }

  private error() {
    const active = this.active
    const desired = this.pending ?? active
    this.stop()
    if (active && desired) {
      const previous = this.suspended.size
      for (const study of active.studies) {
        const key = active.keys.get(study.id)
        if (key && study.origin.kind === 'script') {
          this.suspended.set(study.id, key)
        }
      }
      if (previous !== this.suspended.size) {
        this.fail()
        this.update(desired.data, 'same', desired.studies, false)
        return
      }
    }
    this.failed = true
    this.display(empty, false, {})
    this.fail()
  }

  restart(clear = false) {
    this.stop()
    this.failed = false
    this.suspended.clear()
    if (clear) {
      this.rows = empty
      this.errors = noErrors
      this.show(empty, false, noErrors)
    }
  }

  stop() {
    if (this.worker) {
      this.worker.close()
      this.worker = undefined
    }
    this.active = this.pending = this.ready = undefined
  }
}

export class ChartStudyClient {
  private readonly workers: StudyWorker[]
  private readonly rows = [empty, empty]
  private readonly diagnostics = [noErrors, noErrors]
  private hasScripts = false

  constructor(
    show: (rows: StudyValues, pending: boolean, errors: StudyErrors, changed: StudyValues) => void,
    fail: () => void
  ) {
    this.workers = [openStudies, openScripts].map(
      (open, index) =>
        new StudyWorker(
          open,
          (rows, pending, errors) => {
            this.rows[index] = rows
            this.diagnostics[index] = errors
            show(
              { ...this.rows[0], ...this.rows[1] },
              pending,
              { ...this.diagnostics[0], ...this.diagnostics[1] },
              rows
            )
          },
          fail
        )
    )
  }

  update(data: ChartView, change: BarChange, studies: StudyInstance[], pinned: boolean) {
    const scripts =
      pinned || data.studyValues || data.studyErrors
        ? []
        : studies.filter((s) => s.origin.kind === 'script')
    if (!scripts.length && this.hasScripts) {
      this.workers[1].restart(true)
    }
    this.hasScripts = !!scripts.length
    this.workers[0].update(
      data,
      change,
      this.hasScripts ? studies.filter((s) => s.origin.kind === 'builtin') : studies,
      pinned
    )
    if (this.hasScripts) {
      this.workers[1].update(data, change, scripts, false)
    }
  }

  restart() {
    for (const worker of this.workers) {
      worker.restart()
    }
  }
  stop() {
    for (const worker of this.workers) {
      worker.stop()
    }
  }
}
