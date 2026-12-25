import { useState } from 'react'
import { ChevronDown, Code2, MessageSquarePlus } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import { supports, type BoundChart, type ChartView } from '../../../../shared/chart'
import { intervals, type Timeframe } from '../../../../shared/rpc-contract/chart-params'
import { openWorkspaceAutomations } from '../automations/open-workspace-automations'
import { addQuoteToWorkspaceChat } from '../native-chat/selection-quotes/native-chat-workspace-selection'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import type { InvestmentModel } from './investment-context'
import { investmentSessionTabs } from './investment-sessions'
import { SessionChoices } from './SessionChoices'

const QUICK_INTERVALS: readonly Timeframe[] = ['1m', '5m', '15m', '1H', '1D', '1W']

export type IntervalState = 'active' | 'available' | 'unloaded' | 'disabled'

export function resolveIntervalStatus(
  data: ChartView,
  value: Timeframe,
  pinned: boolean,
  t: Translate
): { status: IntervalState; reason?: string } {
  if (data.tf === value) {
    return { status: 'active' }
  }
  if (pinned) {
    return {
      status: 'disabled',
      reason: t('investment.chart.tfPinned', 'Pinned snapshots keep their original timeframe.')
    }
  }
  const resolutions = data.resolutions ?? [data.resolution]
  if (data.sample || resolutions.some((resolution) => supports(resolution, value))) {
    return { status: 'available' }
  }
  const finestIdx = Math.min(...resolutions.map((r) => intervals.indexOf(r)))
  const valueIdx = intervals.indexOf(value)
  if (valueIdx < finestIdx) {
    const isFixedCsv = data.mode === 'fixed' && /\.csv\b/i.test(data.source)
    if (isFixedCsv) {
      return {
        status: 'disabled',
        reason: t('investment.chart.tfCsvOnly', 'CSV snapshot only includes {{range}} bars.', {
          range: resolutions[0]
        })
      }
    }
    if (!data.bars.length) {
      return {
        status: 'disabled',
        reason: t('investment.chart.tfEmpty', 'Load price data before switching timeframes.')
      }
    }
    return {
      status: 'unloaded',
      reason: t('investment.chart.tfUnloaded', '{{tf}} bars not loaded · Click to load', {
        tf: value
      })
    }
  }
  return {
    status: 'disabled',
    reason: t(
      'investment.chart.tfWeeklyMonthly',
      'Weekly bars cannot be rolled into monthly candles.'
    )
  }
}

export function ChartTimeframeControls({
  model,
  data,
  program,
  pinned,
  setTimeframe
}: {
  model: InvestmentModel
  data: ChartView
  program?: Pick<BoundChart, 'programId' | 'programStatus'>
  pinned: boolean
  setTimeframe: (tf: Timeframe) => void
}) {
  const t = useTranslate()
  const [unloadedTf, setUnloadedTf] = useState<Timeframe | null>(null)
  const [choosingSession, setChoosingSession] = useState(false)

  const resolutions = data.resolutions ?? [data.resolution]
  const sortedRes = [...resolutions].sort((a, b) => intervals.indexOf(a) - intervals.indexOf(b))
  const minLocal = sortedRes[0]
  const maxLocal = sortedRes.some((r) => supports(r, '1M')) ? '1M' : sortedRes.at(-1)
  const inlineIntervals = intervals.filter(
    (value) => QUICK_INTERVALS.includes(value) || value === data.tf
  )

  function buildDraft(tf: Timeframe) {
    const parts = [
      `Load ${tf} bars into chart "${data.objectRef.id}"`,
      data.symbol ? `(symbol ${data.symbol})` : '',
      data.source && data.source !== 'No data' ? `from source "${data.source}"` : '',
      `while keeping existing ${minLocal}–${maxLocal} history and drawings intact.`,
      'Include quote.referenceClose, quote.basis, and sessionTimezone if available.'
    ]
    return parts.filter(Boolean).join(' ')
  }

  function sendDraft(tf: Timeframe, sessionId: string) {
    if (
      model.canUseSession(sessionId) &&
      addQuoteToWorkspaceChat(
        model.scope.workspace,
        { kind: 'structured-session', sessionId },
        buildDraft(tf)
      )
    ) {
      setUnloadedTf(null)
      setChoosingSession(false)
      toast.success(t('investment.watchAppended', 'Added to the chat draft without sending.'))
    } else {
      toast.error(
        t(
          'investment.appendFailed',
          'The destination could not be verified. Check the conversation and try again.'
        )
      )
    }
  }

  function askAgent(tf: Timeframe) {
    const tabs = investmentSessionTabs(useAppStore.getState(), model.scope)
    const recent = [...tabs].sort((a, b) => (b.lastFocusedAt ?? 0) - (a.lastFocusedAt ?? 0))[0]
    if (recent && (recent.lastFocusedAt || tabs.length === 1)) {
      sendDraft(tf, recent.entityId)
      return
    }
    setChoosingSession(true)
  }

  function renderInlineButton(value: Timeframe) {
    const { status, reason } = resolveIntervalStatus(data, value, pinned, t)
    const button = (
      <Button
        key={value}
        size="toolbar"
        variant={
          status === 'active' ? 'secondary' : status === 'unloaded' ? 'ghost-muted-inset' : 'ghost'
        }
        disabled={status === 'disabled'}
        aria-pressed={status === 'active'}
        data-tf={value}
        data-tf-state={status}
        onClick={() => {
          if (status === 'available') {
            setTimeframe(value)
          } else if (status === 'unloaded') {
            setChoosingSession(false)
            setUnloadedTf(value)
          }
        }}
      >
        {value}
      </Button>
    )
    if (status === 'disabled' || status === 'unloaded') {
      return (
        <Tooltip key={value}>
          <TooltipTrigger asChild>
            <span className="inline-flex">{button}</span>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {reason}
          </TooltipContent>
        </Tooltip>
      )
    }
    return button
  }

  const menuItems = intervals.map((value) => {
    const { status, reason } = resolveIntervalStatus(data, value, pinned, t)
    if (status === 'unloaded') {
      return (
        <DropdownMenuItem
          key={value}
          data-tf-menu={value}
          onSelect={() => {
            setChoosingSession(false)
            setUnloadedTf(value)
          }}
          className="justify-between"
        >
          <span className="text-muted-foreground">{value}</span>
          <span className="text-2xs text-muted-foreground">
            {t('investment.chart.loadLabel', 'Load…')}
          </span>
        </DropdownMenuItem>
      )
    }
    return (
      <DropdownMenuRadioItem
        key={value}
        value={value}
        disabled={status === 'disabled'}
        title={reason}
        onSelect={() => {
          if (status === 'available') {
            setTimeframe(value)
          }
        }}
      >
        {value}
      </DropdownMenuRadioItem>
    )
  })

  return (
    <Popover
      open={unloadedTf !== null}
      onOpenChange={(open) => {
        if (!open) {
          setUnloadedTf(null)
          setChoosingSession(false)
        }
      }}
    >
      <PopoverAnchor asChild>
        <div className="flex items-center">
          <div className="hidden items-center gap-0.5 @md:flex">
            {inlineIntervals.map(renderInlineButton)}
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="toolbar"
                variant="outline"
                className="@md:hidden"
                disabled={pinned}
                aria-label={t('investment.chart.timeframe', 'Timeframe')}
              >
                {data.tf} <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuRadioGroup value={data.tf}>{menuItems}</DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon-toolbar"
                variant="ghost"
                className="hidden @md:inline-flex"
                disabled={pinned}
                aria-label={t('investment.chart.moreTimeframes', 'More timeframes')}
              >
                <ChevronDown />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuRadioGroup value={data.tf}>{menuItems}</DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </PopoverAnchor>
      {unloadedTf && (
        <PopoverContent align="start" className="w-80">
          <div className="space-y-2.5 text-xs">
            {choosingSession ? (
              <div className="scrollbar-sleek max-h-72 overflow-y-auto">
                <SessionChoices
                  sessions={model.sessions}
                  choose={(sessionId) => sendDraft(unloadedTf, sessionId)}
                  cancel={() => setChoosingSession(false)}
                />
              </div>
            ) : (
              <>
                <div className="space-y-1">
                  <p className="font-medium text-foreground">
                    {t('investment.chart.loadTfTitle', '{{tf}} bars are not loaded yet', {
                      tf: unloadedTf
                    })}
                  </p>
                  <p className="text-muted-foreground">
                    {t(
                      'investment.chart.loadTfBody',
                      'Available locally: {{min}}–{{max}}. Load {{tf}} bars to view intraday candles (your daily history and drawings stay intact).',
                      { min: minLocal, max: maxLocal, tf: unloadedTf }
                    )}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button size="xs" onClick={() => askAgent(unloadedTf)}>
                    <MessageSquarePlus />
                    {t('investment.chart.askLoadTf', 'Ask agent to load {{tf}} bars', {
                      tf: unloadedTf
                    })}
                  </Button>
                  {program?.programId && (
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() => {
                        setUnloadedTf(null)
                        openWorkspaceAutomations({
                          page: 'list',
                          programs: { workspace: model.scope.workspace, id: program.programId! }
                        })
                      }}
                    >
                      <Code2 />
                      {t('investment.programs.title', 'My code')}
                    </Button>
                  )}
                </div>
              </>
            )}
          </div>
        </PopoverContent>
      )}
    </Popover>
  )
}
