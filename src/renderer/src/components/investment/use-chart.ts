import { chartFailure } from './chart-error'
import { subscribeChart } from './chart-subscription'
import { useEffect, useLayoutEffect, useState, useRef, useEffectEvent } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import type { BoundChart, ChartResult } from '../../../../shared/chart'
import type { DesktopAssets } from '../../../../shared/desktop-assets'
import type { ChartCommand, Timeframe } from '../../../../shared/rpc-contract/chart-params'
import { isEmptyChartObjectId } from './workspace-object-ref'

export function useChart(
  api: DesktopAssets | undefined,
  workspace: string,
  symbol: string,
  pinned?: string,
  paneTf?: Timeframe
) {
  const t = useTranslate()
  const [state, setState] = useState<BoundChart>()
  const [error, setError] = useState('')
  const [readError, setReadError] = useState('')
  const [program, setProgram] = useState<Pick<BoundChart, 'programId' | 'programStatus'>>()
  const [deleted, setDeleted] = useState(false)

  const subscription = useRef<ReturnType<typeof subscribeChart> | undefined>(undefined)
  const [stale, setStale] = useState(false)
  const selector = `id:${workspace}`
  const initialTimeframe = useEffectEvent(() => paneTf)
  const readFailed = useEffectEvent(() =>
    setReadError(
      pinned
        ? t(
            'investment.chart.snapshotUnavailable',
            'This chart citation is unavailable. Open the latest chart instead.'
          )
        : t(
            'investment.chart.readFailed',
            'Could not open this chart. Check the workspace and chart name.'
          )
    )
  )
  useEffect(() => {
    setState(undefined)
    setProgram(undefined)
    setDeleted(false)
    setReadError('')
    setStale(false)
    setError('')
    if (!api || isEmptyChartObjectId(symbol)) {
      return
    }
    const session = subscribeChart(api, workspace, selector, symbol, pinned, initialTimeframe(), {
      setState,
      setProgram,
      setDeleted,
      clearError: () => setError(''),
      readFailed: () => {
        setStale(true)
        readFailed()
      },
      readSucceeded: () => {
        setStale(false)
        setReadError('')
      }
    })
    subscription.current = session
    return () => {
      session.stop()
      subscription.current = undefined
    }
  }, [api, selector, symbol, pinned, workspace])
  useLayoutEffect(() => {
    subscription.current?.select(paneTf)
  }, [paneTf])
  const run = (
    command: ChartCommand,
    onSuccess?: (result: ChartResult) => void,
    onFailure?: (message: string) => void
  ) => {
    if (!api || pinned || deleted || isEmptyChartObjectId(symbol)) {
      return
    }
    setError('')
    subscription.current?.run(command, onSuccess, (error) => {
      ;(onFailure ?? setError)(chartFailure(t, command, error))
    })
  }

  return {
    state,
    program,
    deleted,
    stale,
    retry: () => subscription.current?.retry(),
    error: readError || error,
    setError,
    selector,
    run
  }
}
