import { memo, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { LensDetail } from './lens-api'
import { Button } from '../ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible'

const batch = 5

export const LensForecastHistory = memo(function LensForecastHistory({
  history
}: {
  history: NonNullable<LensDetail['forecasts']>
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const [limit, setLimit] = useState(batch)
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 })
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
  return (
    <section className="border-b pb-3 text-xs tabular-nums wrap-anywhere">
      <Collapsible>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <CollapsibleTrigger asChild>
            <Button size="xs" variant="ghost" className="group -ml-2">
              <ChevronRight className="size-3.5 group-data-[state=open]:rotate-90" />
              {t('investment.lens.forecasts.history', 'Forecast history')}
            </Button>
          </CollapsibleTrigger>
          <dl className="flex flex-wrap gap-x-4 gap-y-1">
            <div className="flex gap-1.5">
              <dt className="text-muted-foreground">
                {t('investment.lens.forecasts.open', 'Open')}
              </dt>
              <dd className="font-medium">{history.pending}</dd>
            </div>
            <div className="flex gap-1.5">
              <dt className="text-muted-foreground">
                {t('investment.lens.forecasts.reviewed', 'Reviewed')}
              </dt>
              <dd className="font-medium">{history.resolved}</dd>
            </div>
          </dl>
        </div>
        {history.totals.length > 0 && (
          <div className="scrollbar-sleek mt-2 max-h-36 overflow-auto">
            <table className="w-full table-fixed text-right">
              <thead
                lang={locale}
                className="sticky top-0 bg-background text-2xs hyphens-auto text-muted-foreground align-bottom"
              >
                <tr>
                  <th scope="col" className="w-2/5 pb-1 text-left font-medium">
                    {t('investment.lens.forecasts.target', 'Target')}
                  </th>
                  <th scope="col" className="pb-1 pl-2 font-medium">
                    {t('investment.lens.forecasts.mean', 'Mean probability')}
                  </th>
                  <th scope="col" className="pb-1 pl-2 font-medium">
                    {t('investment.lens.forecasts.frequency', 'Observed frequency')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {history.totals.map(({ target, meanProbability, occurred, count }) => (
                  <tr key={target}>
                    <th scope="row" className="py-1 text-left font-normal">
                      <bdi>{target}</bdi>
                    </th>
                    <td className="py-1 pl-2">{percent.format(meanProbability)}</td>
                    <td className="py-1 pl-2">
                      {percent.format(occurred / count)}{' '}
                      <span className="inline-block text-muted-foreground">
                        ({occurred}/{count})
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <CollapsibleContent>
          <ol className="divide-y">
            {history.recent
              .slice(0, limit)
              .map(({ id, cutoff, dueAt, premise, review, results }) => (
                <li key={id} className="space-y-2 py-3 leading-5 last:pb-0">
                  <div className="flex flex-wrap gap-x-4 text-2xs text-muted-foreground">
                    <span>
                      {t('investment.lens.forecasts.cutoff', 'Cutoff')}{' '}
                      <time dateTime={cutoff}>{date.format(Date.parse(cutoff))}</time>
                    </span>
                    <span>
                      {t('investment.lens.forecasts.due', 'Due')}{' '}
                      <time dateTime={dueAt}>{date.format(Date.parse(dueAt))}</time>
                    </span>
                  </div>
                  <p dir="auto" className="whitespace-pre-wrap">
                    {premise}
                  </p>
                  <ul className="space-y-1">
                    {results.map(({ target, probability, occurred }) => (
                      <li
                        key={target}
                        className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3"
                      >
                        <bdi className="font-medium">{target}</bdi>
                        <span>
                          {percent.format(probability)} ·{' '}
                          {occurred === undefined
                            ? t('investment.lens.forecasts.open', 'Open')
                            : occurred
                              ? t('investment.lens.forecasts.occurred', 'Occurred')
                              : t('investment.lens.forecasts.absent', 'Did not occur')}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {review && (
                    <div className="space-y-1 rounded-md bg-muted/40 p-2.5">
                      <div className="text-2xs text-muted-foreground">
                        {t('investment.lens.forecasts.observed', 'Observed')}{' '}
                        <time dateTime={review.observedAt}>
                          {date.format(Date.parse(review.observedAt))}
                        </time>
                      </div>
                      <p dir="auto" className="whitespace-pre-wrap">
                        {review.actual}
                      </p>
                      {review.hypothesis && (
                        <p>
                          <span className="mr-1 text-muted-foreground">
                            {t('investment.lens.forecasts.hypothesis', 'Hypothesis')}
                          </span>{' '}
                          <bdi>{review.hypothesis}</bdi>
                        </p>
                      )}
                      {review.lesson && (
                        <p>
                          <span className="mr-1 text-muted-foreground">
                            {t('investment.lens.forecasts.lesson', 'Lesson')}
                          </span>{' '}
                          <bdi>{review.lesson}</bdi>
                        </p>
                      )}
                    </div>
                  )}
                </li>
              ))}
          </ol>
          {history.recent.length > limit && (
            <Button
              size="xs"
              variant="ghost-muted"
              className="mt-2 -ml-2"
              onClick={() => setLimit(limit + batch)}
            >
              {t('investment.lens.forecasts.more', 'Show older forecasts')}
            </Button>
          )}
        </CollapsibleContent>
      </Collapsible>
    </section>
  )
})
