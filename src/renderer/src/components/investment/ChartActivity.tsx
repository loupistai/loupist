import { Activity, ChevronRight } from 'lucide-react'
import { useIntlLocale, useTranslate, type Translate } from '@/i18n/use-translate'
import type { ChartSignalLink, ChartState } from '../../../../shared/chart'
import { Button } from '../ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'

function signalName(t: Translate, state: ChartState, link: ChartSignalLink) {
  const study = state.studies.find((item) => item.id === link.studyId)
  if (study?.origin.kind === 'script' && study.origin.versionHash === link.versionHash) {
    const { manifest } = study.origin
    const plot = manifest.plots.find((item) => item.key === link.key)
    return [study.label || manifest.shortTitle || manifest.name, plot?.label]
      .filter(Boolean)
      .join(' · ')
  }
  return t('investment.study.signal', 'Signal')
}

function signalInterval(locale: string, tf: ChartSignalLink['tf']) {
  const units: Record<string, string> = { m: 'minute', H: 'hour', D: 'day', W: 'week', M: 'month' }
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: units[tf.slice(-1)],
    unitDisplay: 'long'
  }).format(Number.parseInt(tf, 10))
}

function outcome(t: Translate, wake: NonNullable<ChartSignalLink['lastWake']>) {
  switch (wake.outcome) {
    case 'recorded':
      return t('investment.study.signalRecorded', 'Run recorded')
    case 'limited':
      return t('investment.study.signalLimited', 'Skipped to limit frequent runs')
    case 'busy':
      return t('investment.study.signalBusy', 'Skipped while running or cooling down')
    case 'background':
      return t('investment.study.signalPaused', 'Background execution is off')
    case 'unavailable':
      return t('investment.study.signalUnavailable', 'Automation unavailable')
    case undefined:
    case 'unconfirmed':
      return t('investment.study.signalUnknown', 'Run unconfirmed')
  }
}

export function ChartActivity({ state }: { state: ChartState }) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const { feed, signalLinks = [] } = state
  if (!feed && !signalLinks.length) {
    return null
  }
  const missed = signalLinks.reduce((total, link) => total + (link.missed ?? 0), 0)
  const stamp = (ms: number) => new Date(ms).toLocaleString(locale)
  const title = t('investment.chart.activity', 'Data and signals')
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          size="toolbar"
          variant="ghost"
          aria-label={missed ? undefined : title}
        >
          <Activity />
          {missed > 0 &&
            t('investment.study.recoveredCount', 'Missed signals · {{number}}', { number: missed })}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 max-w-full" aria-label={title}>
        <div className="max-h-80 space-y-2 overflow-y-auto scrollbar-sleek text-xs">
          <p className="font-medium">{title}</p>
          {feed && (
            <div className="space-y-1 text-muted-foreground">
              {feed.quote && (
                <p>
                  {t('investment.chart.quoteTime', 'Price observed {{time}}', {
                    time: stamp(feed.quote.observedMs)
                  })}
                </p>
              )}
              {feed.pricedAt !== undefined && (
                <p>
                  {t('investment.chart.priceReceived', 'Price received {{time}}', {
                    time: stamp(feed.pricedAt)
                  })}
                </p>
              )}
              <p>
                {t('investment.chart.messageReceived', 'Last message {{time}}', {
                  time: stamp(feed.received)
                })}
              </p>
            </div>
          )}
          {signalLinks.map((link) => (
            <div key={link.studyId} className="space-y-1 border-t pt-2">
              <p className="wrap-anywhere">
                <bdi>{signalName(t, state, link)}</bdi> · {signalInterval(locale, link.tf)}
              </p>
              {link.blocked && (
                <p className="text-status-warning-text">
                  {t(
                    'investment.study.signalRebind',
                    'Source changed. Reconnect this signal in study settings.'
                  )}
                </p>
              )}
              {link.lastWake && (
                <p>
                  {outcome(t, link.lastWake)} · {stamp(link.lastWake.at)}
                </p>
              )}
              {!!link.earlierWakes?.length && (
                <Collapsible>
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost-muted-disclosure"
                      size="xs-tight"
                      className="group -ml-1"
                    >
                      <ChevronRight className="size-3 group-data-[state=open]:rotate-90" />
                      {t('investment.study.earlierSignals', 'Earlier signals')}
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <div className="mt-1 space-y-0.5 pl-4 text-muted-foreground">
                      {link.earlierWakes.map((request) => (
                        <p key={request.signalId}>
                          {outcome(t, request)} · {stamp(request.at)}
                        </p>
                      ))}
                    </div>
                  </CollapsibleContent>
                </Collapsible>
              )}
              {link.lastMissed !== undefined && (
                <p>
                  {t(
                    'investment.study.signalRecovered',
                    'Missed {{number}}. Last at {{time}}. No delayed runs.',
                    { number: link.missed ?? 0, time: stamp(link.lastMissed) }
                  )}
                </p>
              )}
              {link.unresolvedThrough !== undefined && (
                <p className="text-status-warning-text">
                  {t(
                    'investment.study.signalIncomplete',
                    'Could not verify signals through {{time}}.',
                    { time: stamp(link.unresolvedThrough) }
                  )}
                </p>
              )}
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}
