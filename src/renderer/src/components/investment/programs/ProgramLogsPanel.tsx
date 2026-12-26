import { useCallback, useSyncExternalStore } from 'react'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { Copy, Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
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

type LogTarget = {
  selector: string
  id: string
  revision: string
  runStarted?: number
  running: boolean
}

function logStream(targetKey: string, { selector, id, revision, runStarted, running }: LogTarget) {
  const listeners = new Set<() => void>()
  let state: LogsState = { status: 'loading', tail: '', refreshing: false }
  let pending = false
  let stop: (() => void) | undefined
  function publish(next: LogsState) {
    if (
      state.status !== next.status ||
      state.tail !== next.tail ||
      state.refreshing !== next.refreshing
    ) {
      state = next
      listeners.forEach((notify) => notify())
    }
  }
  async function fetchLogs(manual = false) {
    if (pending) {
      return
    }
    pending = true
    if (manual) {
      publish({ ...state, refreshing: true })
    }
    try {
      const [row] = (await window.api?.loupist?.programs({ program: 'logs', selector, id })) ?? []
      if (row?.id !== id || row.revision !== revision || row.last?.started !== runStarted) {
        publish({ status: 'error', tail: '', refreshing: false })
        return
      }
      publish({ status: 'ready', tail: row.last?.log ?? '', refreshing: false })
    } catch {
      publish({ status: 'error', tail: '', refreshing: false })
    } finally {
      pending = false
    }
  }
  return {
    refresh: () => void fetchLogs(true),
    snapshot: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify)
      if (listeners.size === 1) {
        if (running) {
          stop = installWindowVisibilityInterval({
            run: () => void fetchLogs(),
            intervalMs: 1000,
            slowWhileUnfocused: true
          })
        } else {
          void fetchLogs()
        }
      }
      return () => {
        listeners.delete(notify)
        if (!listeners.size) {
          stop?.()
          streams.delete(targetKey)
        }
      }
    }
  }
}

const streams = new Map<string, ReturnType<typeof logStream>>()

export function useProgramLogs({
  selector,
  id,
  revision,
  running,
  enabled,
  runStarted
}: LogTarget & { enabled: boolean }) {
  const profile = useAppStoreKey('activeOrcaProfileId')
  const targetKey = JSON.stringify([profile, selector, id, revision, runStarted, running])
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!enabled) {
        return () => {}
      }
      const stream =
        streams.get(targetKey) ??
        logStream(targetKey, { selector, id, revision, runStarted, running })
      streams.set(targetKey, stream)
      return stream.subscribe(notify)
    },
    [enabled, targetKey, selector, id, revision, runStarted, running]
  )
  const state = useSyncExternalStore(subscribe, () =>
    enabled ? streams.get(targetKey)?.snapshot() : undefined
  )
  const refresh = useCallback(() => streams.get(targetKey)?.refresh(), [targetKey])
  if (!state) {
    return {
      status: enabled ? ('loading' as const) : ('idle' as const),
      tail: '',
      refreshing: false,
      refresh
    }
  }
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
    revision: program.revision,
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
