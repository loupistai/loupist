import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { WatchQuote } from '../../../../shared/desktop-assets'
import { cn } from '@/lib/class-names'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { formatHeadlineBasisTag, formatHeadlineTooltip } from './chart-headline-format'
import { formatWatchQuote, watchDeltaToneClass } from './watch-quote-format'

export function WatchQuoteValue({
  quote,
  compact = false
}: {
  quote: WatchQuote
  compact?: boolean
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const value = formatWatchQuote(quote, locale)
  if (!value) {
    return null
  }
  const observed = quote.observedMs > 0 ? new Date(quote.observedMs) : undefined
  const basisTag = formatHeadlineBasisTag(t, quote.basis, quote.session, quote.period)
  const content = (
    <span
      data-watch-quote={!compact || undefined}
      data-watch-strip-quote={compact || undefined}
      data-watch-quote-fallback={quote.stale || undefined}
      className={cn(
        'flex min-w-0 flex-col items-end tabular-nums',
        compact ? 'text-2xs' : 'text-xs',
        quote.stale && 'opacity-75'
      )}
    >
      <span className="flex w-full flex-wrap items-baseline justify-end gap-x-1.5 font-mono whitespace-normal">
        <span
          className={cn(
            'font-medium wrap-anywhere',
            quote.stale ? 'text-muted-foreground' : 'text-foreground'
          )}
        >
          {value.priceText}
        </span>
        {value.deltaText && (
          <span
            className={cn(
              'text-right @sm:min-w-14',
              quote.stale ? 'text-muted-foreground' : watchDeltaToneClass(value.direction)
            )}
          >
            {value.deltaText}
            {!compact && basisTag && (
              <span className="ml-1 font-sans text-3xs text-muted-foreground">{basisTag}</span>
            )}
          </span>
        )}
      </span>
      {observed && (
        <time className="text-2xs text-muted-foreground" dateTime={observed.toISOString()}>
          {observed.toLocaleString(locale, {
            dateStyle: 'short',
            timeStyle: quote.stale ? 'short' : 'medium'
          })}
        </time>
      )}
    </span>
  )
  if (!quote.stale && !basisTag) {
    return content
  }
  const detail = formatHeadlineTooltip(t, locale, quote)
  const tooltip = quote.stale
    ? t('investment.watchQuote.lastChartClose', 'Last chart close · {{detail}}', { detail })
    : detail
  return (
    <Tooltip>
      <TooltipTrigger asChild>{content}</TooltipTrigger>
      <TooltipContent side="top" sideOffset={4}>
        {tooltip}
      </TooltipContent>
    </Tooltip>
  )
}
