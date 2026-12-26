import type { ChartBar } from '../../../../shared/rpc-contract/chart-params'
import { heikinAshi } from './chart-series'
import { serveChartWorker } from './chart-worker-pool'

export type SeriesRequest = { bars: ChartBar[]; previous?: ChartBar }

serveChartWorker<SeriesRequest, ChartBar[]>(() => (data) => heikinAshi(data.bars, data.previous))
