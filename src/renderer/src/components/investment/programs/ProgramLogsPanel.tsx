import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Copy, Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { installWindowVisibilityInterval } from '@/lib/window-activity/window-visibility-interval'
import type { Program } from '../../../../../shared/rpc-contract/program-params'
import { Button } from '../../ui/button'
import { programIsRunning } from './ProgramControls'

type LogsState = {
  targetKey: string
  status: 'idle' | 'loading' | 'ready' | 'error'
  tail: string
  refreshing: boolean
}

type LogRequestTracker = {
  seq: number
  pending: boolean
  active: boolean
  loadedTargetKey: string | null
}

async function fetchProgramLogs({
  tracker,
  selector,
  id,
  targetKey,
  manual,
  setState
}: {
  tracker: LogRequestTracker
  selector: string
  id: string
  targetKey: string
  manual: boolean
  setState: Dispatch<SetStateAction<LogsState>>
}): Promise<void> {
  const api = window.api?.loupist
  if (!api?.programs) {
    setState({ targetKey, status: 'error', tail: '', refreshing: false })
    return
  }
  if (!manual && tracker.pending) {
    return
  }
  const seq = ++tracker.seq
  tracker.pending = true
  const hasLoaded = tracker.loadedTargetKey === targetKey
  if (manual || !hasLoaded) {
    setState((prev) => {
      const sameTarget = prev.targetKey === targetKey
      return {
        targetKey,
        status: hasLoaded && sameTarget ? prev.status : 'loading',
        tail: sameTarget ? prev.tail : '',
        refreshing: manual
      }
    })
  }
  try {
    const rows = await api.programs({ program: 'logs', selector, id })
    if (!tracker.active || tracker.seq !== seq) {
      return
    }
    tracker.loadedTargetKey = targetKey
    setState({
      targetKey,
      status: 'ready',
      tail: rows[0]?.last?.log ?? '',
      refreshing: false
    })
  } catch {
    if (!tracker.active || tracker.seq !== seq) {
      return
    }
    setState((prev) => ({
      targetKey,
      status: 'error',
      tail: prev.targetKey === targetKey ? prev.tail : '',
      refreshing: false
    }))
  } finally {
    if (tracker.seq === seq) {
      tracker.pending = false
    }
  }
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
  const targetKey = `${selector}\0${id}\0${runStarted ?? ''}`
  const [state, setState] = useState<LogsState>(() => ({
    targetKey,
    status: enabled ? 'loading' : 'idle',
    tail: '',
    refreshing: false
  }))
  const requestRef = useRef<LogRequestTracker>({
    seq: 0,
    pending: false,
    active: true,
    loadedTargetKey: null
  })

  useEffect(() => {
    const tracker = requestRef.current
    tracker.active = true
    if (tracker.loadedTargetKey !== targetKey) {
      tracker.loadedTargetKey = null
    }
    if (!enabled) {
      return () => {
        tracker.active = false
        tracker.pending = false
      }
    }
    void fetchProgramLogs({ tracker, selector, id, targetKey, manual: false, setState })
    const stop = running
      ? installWindowVisibilityInterval({
          run: () =>
            void fetchProgramLogs({ tracker, selector, id, targetKey, manual: false, setState }),
          intervalMs: 1000,
          slowWhileUnfocused: true
        })
      : undefined
    return () => {
      tracker.active = false
      tracker.pending = false
      stop?.()
    }
  }, [enabled, running, selector, id, targetKey])

  const refresh = useCallback(() => {
    void fetchProgramLogs({
      tracker: requestRef.current,
      selector,
      id,
      targetKey,
      manual: true,
      setState
    })
  }, [selector, id, targetKey])

  if (state.targetKey !== targetKey) {
    return {
      status: enabled ? ('loading' as const) : ('idle' as const),
      tail: '',
      refreshing: false,
      refresh
    }
  }
  return { status: state.status, tail: state.tail, refreshing: state.refreshing, refresh }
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

  const copyLogs = async () => {
    if (!tail) {
      return
    }
    try {
      await navigator.clipboard.writeText(tail)
      toast.success(t('investment.programs.logsCopied', 'Copied output logs.'))
    } catch {
      toast.error(t('investment.programs.logsCopyFailed', 'Could not copy logs.'))
    }
  }

  return (
    <div className="overflow-hidden rounded-lg border border-border/70 bg-card">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2 text-2xs font-medium text-muted-foreground">
          {running ? (
            <span className="size-1.5 shrink-0 rounded-full bg-status-success" aria-hidden />
          ) : null}
          <span className="uppercase tracking-wider">{t('investment.programs.logs', 'Logs')}</span>
          {ended && exitValue !== undefined ? (
            <span
              className={cn(
                'rounded-full border border-border/70 bg-background px-1.5 py-0.5 font-mono text-3xs tabular-nums',
                failedExit && 'border-destructive/40 text-destructive'
              )}
            >
              {t('investment.programs.exit', 'Exit')} {exitValue ?? '—'}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          {tail ? (
            <Button type="button" size="xs" variant="ghost" onClick={() => void copyLogs()}>
              <Copy className="size-3" aria-hidden />
              {t('investment.programs.copyLogs', 'Copy')}
            </Button>
          ) : null}
          <Button type="button" size="xs" variant="ghost" disabled={refreshing} onClick={refresh}>
            <RefreshCw
              className={cn('size-3', refreshing && 'animate-spin motion-reduce:animate-none')}
              aria-hidden
            />
            {t('investment.programs.refreshLogs', 'Refresh')}
          </Button>
        </div>
      </div>
      <div
        className={cn(
          'scrollbar-sleek overflow-auto bg-muted/30 px-3 py-2.5 font-mono text-xs text-foreground',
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
