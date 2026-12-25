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
import type { BoundChart, ChartCoverage, ChartView } from '../../../../shared/chart'
import type { SeriesMode, PriceScale } from './chart-series'
import type { Timeframe } from '../../../../shared/rpc-contract/chart-params'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import { ShortcutKeyCombo } from '../ui/ShortcutKeyCombo'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { ChartTimeframeControls } from './ChartTimeframeControls'
import type { InvestmentModel } from './investment-context'

export function ChartToolbar({
  model,
  program,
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
  model: InvestmentModel
  program?: Pick<BoundChart, 'programId' | 'programStatus'>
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
    ['percentage', t('investment.chart.percentVisible', '% (visible)')]
  ] as const
  const [, mode, Icon] = modes.find(([id]) => id === series) ?? modes[0]
  return (
    <div className="flex flex-wrap items-center gap-1 border-b px-2 py-1">
      <ChartTimeframeControls
        model={model}
        data={data}
        program={program}
        pinned={pinned}
        setTimeframe={setTimeframe}
      />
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
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button size="toolbar" variant="ghost" disabled={table || !data.bars.length}>
                {scales.find(([id]) => id === scale)?.[1]}
                <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          {scale === 'percentage' && (
            <TooltipContent side="top" sideOffset={4}>
              {t('investment.chart.percentVisibleHint', 'Percentage change from first visible bar')}
            </TooltipContent>
          )}
        </Tooltip>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup value={scale}>
            {scales.map(([id, label]) => (
              <DropdownMenuRadioItem
                key={id}
                value={id}
                title={
                  id === 'percentage'
                    ? t(
                        'investment.chart.percentVisibleHint',
                        'Percentage change from first visible bar'
                      )
                    : undefined
                }
                onSelect={() => setScale(id)}
              >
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
