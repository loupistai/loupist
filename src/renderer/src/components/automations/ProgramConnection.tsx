import { useEffect, useState } from 'react'
import type { Program } from '../../../../shared/rpc-contract/program-params'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { installWindowVisibilityInterval } from '@/lib/window-activity/window-visibility-interval'

export function ProgramConnection({ p }: { p: Program }) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const [now, setNow] = useState(Date.now)
  const connection = p.connection
  const state = p.connectionState
  const age = connection?.staleAfterSeconds
  useEffect(() => {
    if (age && state?.status === 'connected') {
      return installWindowVisibilityInterval({
        run: () => setNow(Date.now()),
        intervalMs: 1000,
        slowWhileUnfocused: true
      })
    }
    return undefined
  }, [age, state?.status])
  const message =
    p.recovery === 'unavailable'
      ? t(
          'investment.programs.tryFiles',
          'Waiting for access to the approved files. Loupist will check again.'
        )
      : p.recovery === 'retrying'
        ? t('investment.programs.retrying', 'Restart pending. Stop to cancel.')
        : p.recovery === 'exhausted'
          ? t(
              'investment.programs.exhausted',
              'Automatic retries stopped. Check logs before starting again.'
            )
          : p.recovery === 'unconfirmed'
            ? t(
                'investment.programs.unconfirmed',
                'Stop not confirmed. Check the program before trying again.'
              )
            : p.paused
              ? t('investment.programs.pauseHint', 'Automatic starts are paused until you resume.')
              : undefined
  const timestamp = (value: number) =>
    new Date(value).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'medium' })
  const stale = !!age && state?.received && now - state.received > age * 1000
  return (
    <>
      {connection && (
        <div className="flex flex-wrap gap-x-2 gap-y-1 text-muted-foreground">
          <span>
            {connection.location === 'server'
              ? t('investment.programs.server', 'Server')
              : t('investment.programs.thisComputer', 'This computer')}{' '}
            · {connection.name}
          </span>
          <span>
            {connection.management === 'independent'
              ? t('investment.programs.independent', 'Disconnecting leaves the program running.')
              : t('investment.programs.managed', 'Managed by Loupist')}
          </span>
          {state && (
            <span>
              {state.status === 'connected'
                ? stale
                  ? t('investment.programs.noReport', 'No recent update')
                  : t('investment.programs.connected', 'Connected')
                : state.status === 'connecting'
                  ? t('investment.programs.connecting', 'Waiting for data')
                  : state.status === 'disconnected'
                    ? t('investment.programs.disconnected', 'Disconnected')
                    : state.status === 'stopped'
                      ? t('investment.programs.stopped', 'Stopped')
                      : t('investment.programs.unknown', 'Status unknown')}
            </span>
          )}
          {state?.received && (
            <span>
              {t('investment.programs.reported', 'Last report')} {timestamp(state.received)}
            </span>
          )}
          {state?.observed && (
            <span>
              {t('investment.programs.observed', 'Observed')} {timestamp(state.observed)}
            </span>
          )}
          {state?.applied && (
            <span>
              {t('investment.programs.applied', 'Applied')} {timestamp(state.applied)}
            </span>
          )}
        </div>
      )}
      {connection?.writes && (
        <ul className="space-y-0.5 text-xs text-muted-foreground">
          {Object.entries(connection.writes).map(([key, route]) => (
            <li key={key} className="wrap-anywhere">
              <bdi className="font-medium text-foreground">
                {'chart' in route ? route.chart : route.book}
              </bdi>
              {' · '}
              {'chart' in route
                ? t('investment.programs.writeChart', 'Update chart prices')
                : route.marksOnly
                  ? t('investment.programs.writeMarks', 'Update valuations only')
                  : t(
                      'investment.programs.writePositions',
                      'Sync all holdings, including removals'
                    )}
              {' · '}
              <bdi>{route.streamId}</bdi>
            </li>
          ))}
        </ul>
      )}
      {message && (
        <p role="status" className="text-xs text-status-warning-text">
          {message}
        </p>
      )}
    </>
  )
}
