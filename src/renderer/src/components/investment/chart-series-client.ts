import type { ChartView } from '../../../../shared/chart'
import { replaceChartTail } from '../../../../shared/chart-buffer'
import type { ChartBar } from '../../../../shared/rpc-contract/chart-params'
import type { SeriesRequest } from './chart-series.worker'
import { barChange } from './chart-viewport'
import { chartWorkerPool } from './chart-worker-pool'

const openSeries = chartWorkerPool<SeriesRequest, ChartBar[]>(
  () => new Worker(new URL('./chart-series.worker.ts', import.meta.url), { type: 'module' })
)

type Frame = { data: ChartView; show: (bars: ChartBar[]) => void }

export class ChartSeriesClient {
  private worker?: ReturnType<typeof openSeries>
  private ready?: ChartView
  private bars: ChartBar[] = []
  private active = false
  private latest?: Frame

  constructor(private readonly fail: () => void) {}

  update(data: ChartView, show: Frame['show']) {
    this.latest = { data, show }
    if (this.active) {
      return
    }
    const change = barChange(this.ready, data)
    if (change === 'same') {
      show(this.bars)
      return
    }
    this.active = true
    const from = change === 'reset' ? 0 : change
    const request: SeriesRequest = { bars: data.bars.slice(from), previous: this.bars[from - 1] }
    this.worker ??= openSeries((failed) => {
      const latest = this.latest
      this.stop()
      if (failed) {
        this.fail()
      } else if (latest) {
        this.update(latest.data, latest.show)
      }
    })
    this.worker.send(request, (rows) => {
      if (!this.latest) {
        return
      }
      this.bars = from ? replaceChartTail(this.bars, from, rows) : rows
      this.ready = data
      this.active = false
      const latest = this.latest
      const next = latest.data
      // A continuous feed can outrun the worker. Paint completed frames from the same chart.
      if (
        data.revision !== next.revision &&
        data.objectRef.id === next.objectRef.id &&
        data.tf === next.tf &&
        data.resolution === next.resolution &&
        data.source === next.source &&
        data.layoutRevision === next.layoutRevision
      ) {
        show(this.bars)
      }
      this.update(next, latest.show)
    })
  }

  stop() {
    if (this.worker) {
      this.worker.close()
      this.worker = undefined
      this.bars = []
    }
    this.active = false
    this.latest = this.ready = undefined
  }
}
