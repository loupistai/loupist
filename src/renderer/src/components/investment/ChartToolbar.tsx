import {
  ChartCandlestick,
  ChartLine,
  ChartNoAxesColumn,
  ChartArea,
  ChartNoAxesCombined,
  ChevronDown,
  Eye,
  EyeOff,
  PanelRight,
  Table2
} from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { type ChartCoverage, supports, type ChartView } from '../../../../shared/chart'
import type { SeriesMode, PriceScale } from './chart-series'
import { intervals, type Timeframe } from '../../../../shared/rpc-contract/chart-params'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import { ShortcutKeyCombo } from '../ui/ShortcutKeyCombo'

export function ChartToolbar({
  data,
  coverage,
  pinned,
  series,
  scale,
  setScale,
  table,
  agents,
  dataWindow,
  setAgents,
  setView,
  setTimeframe,
  openPicker,
  toggleData
}: {
  data: ChartView
  coverage: ChartCoverage
  pinned: boolean
  series: SeriesMode
  scale: PriceScale
  setScale: (scale: PriceScale) => void
  table: boolean
  agents: boolean
  dataWindow: boolean
  setAgents: (enabled: boolean) => void
  setView: (view: SeriesMode | 'prices') => void
  setTimeframe: (tf: Timeframe) => void
  openPicker: () => void
  toggleData: () => void
}) {
  const t = useTranslate()
  const disabled = (value: Timeframe) =>
    pinned ||
    (!data.sample &&
      !(data.resolutions ?? [data.resolution]).some((resolution) => supports(resolution, value)))
  const modes = [
    ['candles', t('investment.chart.candleView', 'Candles'), ChartCandlestick],
    ['hollow', t('investment.chart.hollow', 'Hollow'), ChartCandlestick],
    ['ohlc', t('investment.chart.ohlc', 'OHLC bars'), ChartNoAxesColumn],
    ['area', t('investment.chart.area', 'Line / Area'), ChartArea],
    ['heikin', t('investment.chart.heikin', 'Heikin Ashi'), ChartLine]
  ] as const
  const scales = [
    ['normal', t('investment.chart.linear', 'Linear')],
    ['logarithm', t('investment.chart.log', 'Log')],
    ['percentage', '%']
  ] as const
  const [, mode, Icon] = modes.find(([id]) => id === series) ?? modes[0]
  return (
    <div className="flex flex-wrap items-center gap-1 border-b px-2 py-1">
      <div className="hidden items-center @5xl:flex">
        {intervals.map((value) => (
          <Button
            key={value}
            size="toolbar"
            variant={data.tf === value ? 'secondary' : 'ghost'}
            disabled={disabled(value)}
            aria-pressed={data.tf === value}
            onClick={() => setTimeframe(value)}
          >
            {value}
          </Button>
        ))}
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="toolbar" variant="outline" className="@5xl:hidden" disabled={pinned}>
            {data.tf} <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup value={data.tf}>
            {intervals.map((value) => (
              <DropdownMenuRadioItem
                key={value}
                value={value}
                disabled={disabled(value)}
                onSelect={() => setTimeframe(value)}
              >
                {value}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="toolbar"
            variant={table ? 'ghost' : 'secondary'}
            disabled={!data.bars.length}
          >
            <Icon />
            {mode}
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup value={series}>
            {modes.map(([id, label, ModeIcon]) => (
              <DropdownMenuRadioItem
                key={id}
                value={id}
                disabled={(!coverage.candles && id !== 'area') || (pinned && id === 'heikin')}
                onSelect={() => setView(id)}
              >
                <ModeIcon />
                {label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="toolbar" variant="ghost" disabled={table || !data.bars.length}>
            {scales.find(([id]) => id === scale)?.[1]}
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup value={scale}>
            {scales.map(([id, label]) => (
              <DropdownMenuRadioItem key={id} value={id} onSelect={() => setScale(id)}>
                {label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        size="toolbar"
        variant={table ? 'secondary' : 'ghost'}
        aria-pressed={table}
        disabled={!data.bars.length}
        onClick={() => setView('prices')}
      >
        <Table2 />
        {t('investment.chart.prices', 'Prices')}
      </Button>
      {!pinned && (
        <Button
          size="toolbar"
          variant="ghost"
          disabled={table || !data.bars.length}
          aria-keyshortcuts="/"
          onClick={openPicker}
        >
          <ChartNoAxesCombined />
          {t('investment.chart.indicators', 'Indicators')}
          <ShortcutKeyCombo size="compact" keys={['/']} />
        </Button>
      )}
      <Button
        size="toolbar"
        variant={dataWindow ? 'secondary' : 'ghost'}
        aria-pressed={dataWindow}
        disabled={table || !data.bars.length}
        onClick={toggleData}
      >
        <PanelRight />
        {t('investment.study.data', 'Data window')}
      </Button>
      <Button
        size="toolbar"
        variant={agents ? 'secondary' : 'ghost'}
        aria-pressed={agents}
        disabled={table || !data.bars.length}
        onClick={() => setAgents(!agents)}
      >
        {agents ? <Eye /> : <EyeOff />}
        {t('investment.chart.agents', 'Agents')} ·{' '}
        {data.drawings.filter((d) => d.author === 'agent').length +
          data.studies.filter((s) => s.author === 'agent').length}
      </Button>
    </div>
  )
}
