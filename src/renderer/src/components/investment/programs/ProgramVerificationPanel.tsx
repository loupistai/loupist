import type { ReactNode } from 'react'
import { AlertCircle, RotateCw, ShieldAlert } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { Program } from '../../../../../shared/rpc-contract/program-params'
import { Button } from '../../ui/button'
import { labels } from './ProgramForm'
import type { ProgramActions } from './ProgramControls'

export function scriptDisplayPath(p: Program): string | null {
  const relArg = p.args.find(
    (arg) =>
      /\.(?:py|js|mjs|cjs|ts|sh|rb|go)$/i.test(arg) &&
      !arg.startsWith('/') &&
      !/^[A-Za-z]:\\/.test(arg)
  )
  if (relArg) {
    return relArg
  }
  const raw = p.file ?? p.args.find((arg) => /\.(?:py|js|mjs|cjs|ts|sh|rb|go)$/i.test(arg))
  if (!raw) {
    return null
  }
  const parts = raw.split(/[\\/]/).filter(Boolean)
  return parts.length > 2 ? parts.slice(-2).join('/') : raw
}

export function programIsRunning(p: Program) {
  return p.status === 'running' || (!!p.last && p.last.ended === undefined)
}

export function programActionFlags(p: Program) {
  const running = programIsRunning(p)
  const active = running || !!p.next
  const modified = p.status === 'modified'
  const independent = p.connection?.management === 'independent'
  const uncertain = p.recovery === 'unconfirmed'
  const detach = uncertain && p.connectionState?.status !== 'connected'
  const canApproveRestart = modified && !p.pendingLaunch && !uncertain && !p.remoteSession
  const canRestart = running && p.kind === 'daemon' && !uncertain && !p.remoteSession
  const showScheduledRun =
    p.kind === 'scheduled' && !p.pendingLaunch && !uncertain && !p.remoteSession
  return {
    running,
    active,
    independent,
    uncertain,
    detach,
    canApproveRestart,
    canRestart,
    showScheduledRun
  }
}

export function ProgramStatus({ p }: { p: Program }) {
  const t = useTranslate()
  return (
    <span
      role="status"
      className={cn(
        'inline-flex min-w-0 items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground',
        p.status === 'modified' && 'text-status-warning-text',
        p.status === 'error' && 'text-destructive',
        (p.status === 'running' || p.status === 'waiting') && 'text-foreground'
      )}
    >
      <span
        aria-hidden
        className={cn(
          'size-2 shrink-0 rounded-full',
          p.status === 'stopped' && 'bg-muted-foreground/60',
          (p.status === 'running' || p.status === 'waiting') && 'bg-status-success',
          p.status === 'modified' && 'bg-status-warning',
          p.status === 'error' && 'bg-destructive'
        )}
      />
      {p.paused && !programIsRunning(p)
        ? t('investment.programs.paused', 'Paused')
        : labels(t)[p.status]}
    </span>
  )
}

export function ProgramPrimaryAction({
  p,
  actions,
  prominent = false
}: {
  p: Program
  actions: ProgramActions
  prominent?: boolean
}) {
  const t = useTranslate()
  const { busy, control } = actions
  const { active, independent, uncertain, detach, canApproveRestart } = programActionFlags(p)
  const stopEvent =
    (program: 'confirm-stopped' | 'restart' | 'disconnect' | 'stop' | 'start') =>
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation()
      control(program)(event)
    }

  if (p.pendingLaunch) {
    if (!prominent) {
      return null
    }
    return (
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={busy}
        onClick={stopEvent('confirm-stopped')}
      >
        {t('investment.programs.confirmStopped', 'I verified the previous local run stopped')}
      </Button>
    )
  }
  if (canApproveRestart) {
    return (
      <Button
        type="button"
        size="xs"
        variant="default"
        disabled={busy}
        onClick={stopEvent('restart')}
      >
        <RotateCw className="size-3" aria-hidden />
        {t('investment.programs.approveRestart', 'Approve & restart')}
      </Button>
    )
  }
  if (active) {
    return (
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={busy}
        onClick={stopEvent(independent || detach ? 'disconnect' : 'stop')}
      >
        {independent || detach
          ? t('investment.programs.disconnect', 'Disconnect')
          : p.remoteSession
            ? t('investment.programs.stopServer', 'Stop on server')
            : t('investment.programs.stop', 'Stop')}
      </Button>
    )
  }
  return (
    <Button
      type="button"
      size="xs"
      variant={prominent ? 'default' : 'outline'}
      disabled={busy || (uncertain && !p.remoteSession)}
      onClick={stopEvent('start')}
    >
      {p.remoteSession
        ? t('investment.programs.checkServer', 'Reconnect')
        : independent
          ? t('investment.programs.connect', 'Connect')
          : p.paused
            ? t('investment.programs.resume', 'Resume')
            : t('investment.programs.start', 'Start')}
    </Button>
  )
}

function AttentionRow({
  tone,
  message,
  action
}: {
  tone: 'warning' | 'error'
  message: string
  action?: ReactNode
}) {
  const Icon = tone === 'error' ? AlertCircle : ShieldAlert
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={cn(
        'flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs',
        tone === 'error'
          ? 'border-destructive/30 bg-destructive/5 text-destructive'
          : 'border-status-warning-border bg-status-warning-background/40 text-status-warning-text'
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        <span className="leading-relaxed">{message}</span>
      </div>
      {action}
    </div>
  )
}

export function ProgramAttentionBanner({
  p,
  actions,
  onOpenLogs,
  showOpenCode = false
}: {
  p: Program
  actions: ProgramActions
  onOpenLogs?: () => void
  showOpenCode?: boolean
}) {
  const t = useTranslate()
  const { busy, control, perform, open } = actions
  if (p.pendingLaunch) {
    return (
      <AttentionRow
        tone="warning"
        message={t(
          'investment.programs.unconfirmed',
          'Stop not confirmed. Check the program before trying again.'
        )}
        action={
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={control('confirm-stopped')}
          >
            {t('investment.programs.confirmStopped', 'I verified the previous local run stopped')}
          </Button>
        }
      />
    )
  }
  if (p.status === 'modified') {
    return (
      <AttentionRow
        tone="warning"
        message={t(
          'investment.programs.modifiedDetail',
          'The script file changed since your last approval. Review the code before approving and restarting.'
        )}
        action={
          showOpenCode && p.file ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => void perform(open)}
            >
              {t('investment.programs.code', 'Open code')}
            </Button>
          ) : undefined
        }
      />
    )
  }
  if (p.recovery) {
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
            : t(
                'investment.programs.unconfirmed',
                'Stop not confirmed. Check the program before trying again.'
              )
    return (
      <AttentionRow
        tone="warning"
        message={message}
        action={
          onOpenLogs ? (
            <Button type="button" size="xs" variant="ghost" onClick={onOpenLogs}>
              {t('investment.programs.logs', 'Logs')}
            </Button>
          ) : undefined
        }
      />
    )
  }
  if (p.status === 'error') {
    return (
      <AttentionRow
        tone="error"
        message={t(
          'investment.programs.errorBanner',
          'The last run exited with an error. Check logs before starting again.'
        )}
        action={
          onOpenLogs ? (
            <Button type="button" size="xs" variant="ghost" onClick={onOpenLogs}>
              {t('investment.programs.logs', 'Logs')}
            </Button>
          ) : undefined
        }
      />
    )
  }
  return null
}
