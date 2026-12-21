import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { installWindowVisibilityInterval } from '@/lib/window-activity/window-visibility-interval'
import type { Program } from '../../../../../shared/rpc-contract/program-params'
import { Button } from '../../ui/button'
import { programIsRunning } from './ProgramControls'

type LogsState = {
  status: 'idle' | 'loading' | 'ready' | 'error'
  tail: string
  refreshing: boolean
}

export function useProgramLogs({
  selector,
  id,
  running,
  enabled,
  runStarted
}: {
  selector: string
  id: string
  running: boolean
  enabled: boolean
  runStarted?: number
}) {
  const [state, setState] = useState<LogsState>({
    status: enabled ? 'loading' : 'idle',
    tail: '',
    refreshing: false
  })
  const requestRef = useRef({ seq: 0, pending: false, active: true })
  const hasLoadedRef = useRef(false)
  const targetKey = `${selector}\0${id}\0${runStarted ?? ''}`
  const prevTargetKeyRef = useRef(targetKey)

  if (prevTargetKeyRef.current !== targetKey) {
    prevTargetKeyRef.current = targetKey
    hasLoadedRef.current = false
  }

  const read = useCallback(
    async (manual = false) => {
      const api = window.api?.loupist
      if (!api?.programs) {
        setState({ status: 'error', tail: '', refreshing: false })
        return
      }
      if (!manual && requestRef.current.pending) {
        return
      }
      const seq = ++requestRef.current.seq
      requestRef.current.pending = true
      if (manual || !hasLoadedRef.current) {
        setState((prev) => ({
          status: hasLoadedRef.current ? prev.status : 'loading',
          tail: prev.tail,
          refreshing: manual
        }))
      }
      try {
        const rows = await api.programs({ program: 'logs', selector, id })
        if (!requestRef.current.active || requestRef.current.seq !== seq) {
          return
        }
        hasLoadedRef.current = true
        setState({
          status: 'ready',
          tail: rows[0]?.last?.log ?? '',
          refreshing: false
        })
      } catch {
        if (!requestRef.current.active || requestRef.current.seq !== seq) {
          return
        }
        setState((prev) => ({
          status: 'error',
          tail: prev.tail,
          refreshing: false
        }))
      } finally {
        if (requestRef.current.seq === seq) {
          requestRef.current.pending = false
        }
      }
    },
    [selector, id]
  )

  useEffect(() => {
    const tracker = requestRef.current
    tracker.active = true
    if (!enabled) {
      return () => {
        tracker.active = false
        tracker.pending = false
      }
    }
    void read(false)
    const stop = running
      ? installWindowVisibilityInterval({
          run: () => void read(false),
          intervalMs: 1000,
          slowWhileUnfocused: true
        })
      : undefined
    return () => {
      tracker.active = false
      tracker.pending = false
      stop?.()
    }
  }, [enabled, running, runStarted, read])

  const refresh = useCallback(() => {
    void read(true)
  }, [read])

  return { ...state, refresh }
}

export function ProgramLogsPanel({
  selector,
  program,
  compact = false,
  enabled = true
}: {
  selector: string
  program: Program
  compact?: boolean
  enabled?: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const running = programIsRunning(program)
  const { status, tail, refreshing, refresh } = useProgramLogs({
    selector,
    id: program.id,
    running,
    enabled,
    runStarted: program.last?.started
  })
  const ended = program.last?.ended !== undefined
  const exitValue = program.last?.signal ?? program.last?.exitCode
  const failedExit =
    ended &&
    program.last?.exitCode !== 0 &&
    (program.last?.exitCode != null || program.last?.signal != null)

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-2xs font-medium text-muted-foreground">
          <span className="uppercase tracking-wider">{t('investment.programs.logs', 'Logs')}</span>
          {ended && exitValue !== undefined ? (
            <span className={cn('font-mono tabular-nums', failedExit && 'text-destructive')}>
              {t('investment.programs.exit', 'Exit')} {exitValue ?? '—'}
            </span>
          ) : null}
        </div>
        <Button type="button" size="xs" variant="ghost" disabled={refreshing} onClick={refresh}>
          <RefreshCw
            className={cn('size-3', refreshing && 'animate-spin motion-reduce:animate-none')}
            aria-hidden
          />
          {t('investment.programs.refreshLogs', 'Refresh')}
        </Button>
      </div>
      <div
        className={cn(
          'scrollbar-sleek overflow-auto rounded-md border border-border/60 bg-muted/50 px-2.5 py-2 font-mono text-xs text-foreground',
          compact ? 'max-h-48' : 'max-h-72'
        )}
      >
        {status === 'loading' ? (
          <p role="status" className="flex items-center gap-1.5 font-sans text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
            {t('investment.programs.loadingLogs', 'Loading logs…')}
          </p>
        ) : status === 'error' ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 font-sans">
            <span className="text-destructive">
              {t('investment.programs.logsFailed', 'Could not load logs.')}
            </span>
            <Button type="button" size="xs" variant="outline" onClick={refresh}>
              {t('investment.programs.tryAgain', 'Try again')}
            </Button>
          </div>
        ) : tail ? (
          <pre className="whitespace-pre-wrap [overflow-wrap:anywhere]">{tail}</pre>
        ) : (
          <p className="font-sans text-muted-foreground">
            {t('investment.programs.emptyLog', 'No output yet')}
          </p>
        )}
      </div>
    </div>
  )
}
