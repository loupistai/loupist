import { type MouseEvent, type ReactNode, useState } from 'react'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { useAppStore } from '@/store'
import { appStoreActions } from '@/store/actions'
import { activateAndRevealWorkspace } from '@/lib/workspace/activation/worktree-activation'
import { getIndexedWorktreeMap } from '@/store/slices/worktrees/listing/worktree-catalog-index'
import {
  selectWorktreesByRepo,
  selectFolderWorkspaces
} from '@/store/workspaces/catalog/workspace-record-fields'
import { parseWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import type { Program, ProgramControl } from '../../../../../shared/rpc-contract/program-params'
import { Button } from '../../ui/button'
import { Badge } from '../../ui/badge'
import { SwitchIndicator } from '../../ui/switch'
import { useMountedRef } from '@/hooks/useMountedRef'
import { labels } from './ProgramForm'
import { ProgramConnection } from './ProgramConnection'

const loadEditor = () => import('../../file-actions/quick-open/quick-open-file-navigation')

export function programWorkspaceInfo(workspace: string) {
  const state = useAppStore.getState()
  const key = parseWorkspaceKey(workspace)
  if (key?.type === 'folder') {
    const folder = selectFolderWorkspaces(state).find((item) => item.id === key.folderWorkspaceId)
    return folder && { name: folder.name, path: folder.folderPath }
  }
  const tree = getIndexedWorktreeMap(selectWorktreesByRepo(state)).get(workspace)
  return tree && { name: tree.displayName, path: tree.path }
}

export function revealProgramWorkspace(workspace: string) {
  const state = useAppStore.getState()
  if (!activateAndRevealWorkspace(workspace, { executionHostId: 'local' })) {
    throw new Error('unavailable')
  }
  if (state.activeView === 'automations') {
    appStoreActions.setActiveView('terminal')
  }
}

export function programIsRunning(p: Program) {
  return p.status === 'running' || (!!p.last && p.last.ended === undefined)
}

export function ProgramStatus({ p }: { p: Program }) {
  const t = useTranslate()
  return (
    <span
      role="status"
      className={cn(
        'inline-flex min-w-0 items-center gap-1.5 text-xs wrap-anywhere text-muted-foreground',
        p.status === 'modified' && 'text-status-warning-text',
        p.status === 'error' && 'text-destructive'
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

export function ProgramCommand({ p }: { p: Program }) {
  const t = useTranslate()
  const words = labels(t)
  return (
    <div className="space-y-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        {p.mode && (
          <Badge variant={p.mode === 'live' ? 'destructive' : 'secondary'}>{words[p.mode]}</Badge>
        )}
        <span>{words[p.kind]}</span>
        {p.schedule && <span className="font-mono wrap-anywhere">{p.schedule}</span>}
        {p.cwd !== '.' && (
          <span className="wrap-anywhere">
            {t('investment.programs.cwd', 'Working folder in this workspace')}{' '}
            <code className="font-mono whitespace-pre-wrap">{p.cwd}</code>
          </span>
        )}
      </div>
      <code className="block max-h-24 overflow-auto whitespace-pre-wrap rounded-md border border-border/60 bg-muted/40 px-2.5 py-1.5 font-mono text-xs text-foreground [overflow-wrap:anywhere] scrollbar-sleek">
        {[p.command, ...p.args]
          .map((arg) => (/^[\w./-]+$/.test(arg) ? arg : JSON.stringify(arg)))
          .join(' ')}
      </code>
      <p className="text-muted-foreground">
        {p.autoStart
          ? t('investment.programs.approved', 'Approved files are checked before each start.')
          : p.mutable !== false
            ? t(
                'investment.programs.mutable',
                'The program or its dependencies can change. Review each run before it starts.'
              )
            : t(
                'investment.programs.pinned',
                'Changes to this file need your approval. Imported files can still change.'
              )}
      </p>
      <ProgramConnection p={p} />
    </div>
  )
}

type ProgramProps = {
  p: Program
  workspace: string
  children?: ReactNode
}

export function useProgramActions({ p, workspace }: ProgramProps) {
  const t = useTranslate()
  const mounted = useMountedRef()
  const [busy, setBusy] = useState(false)
  const selector = `id:${workspace}`
  const { id, revision } = p
  async function perform(work: () => Promise<unknown>) {
    setBusy(true)
    try {
      await work()
    } catch (error) {
      if (!mounted.current) {
        return
      }
      const message = error instanceof Error ? error.message : ''
      if (message.endsWith('approval_required')) {
        toast.message(t('investment.programs.cancelled', 'Approval cancelled. No new run started.'))
      } else if (message.endsWith('trusted_confirmation_required')) {
        toast.error(
          t('investment.programs.focusRequired', 'Return to the Loupist window and try again.')
        )
      } else if (message.endsWith('file_required')) {
        toast.error(
          t(
            'investment.programs.fileRequired',
            'Start manually, or use a workspace executable or a direct script with supported options for auto-start.'
          )
        )
      } else if (message.endsWith('background_unavailable') || message.includes('at login')) {
        toast.error(
          t(
            'investment.programs.backgroundUnavailable',
            'Check whether this installation and profile can start at login.'
          )
        )
      } else if (message.endsWith('writer_busy')) {
        toast.error(
          t(
            'investment.programs.writerBusy',
            'A connected program is already updating this chart or account. Stop it before switching.'
          )
        )
      } else if (message.endsWith('unconfirmed')) {
        toast.error(
          t(
            'investment.programs.unconfirmed',
            'Stop not confirmed. Check the program before trying again.'
          )
        )
      } else if (message.endsWith('server_connected')) {
        toast.error(
          t(
            'investment.programs.serverConnected',
            'Stop the server program before changing its command or removing it.'
          )
        )
      } else if (message.endsWith('stale')) {
        toast.error(
          t(
            'investment.programs.changed',
            'The program changed. Check its details before trying again.'
          )
        )
      } else {
        toast.error(labels(t).failed)
      }
    }
    if (mounted.current) {
      setBusy(false)
    }
  }
  const control =
    (program: ProgramControl['program']) => (event: MouseEvent<HTMLButtonElement>) => {
      if (event.nativeEvent.isTrusted) {
        void perform(() => window.api.loupist!.programs({ program, selector, id, revision }))
      }
    }
  const open = async () => {
    if (!p.file) {
      return
    }
    const { openQuickOpenFile } = await loadEditor()
    if (!mounted.current) {
      return
    }
    revealProgramWorkspace(workspace)
    const root = programWorkspaceInfo(workspace)?.path
    if (!root) {
      throw new Error('unavailable')
    }
    await openQuickOpenFile(p.file, workspace, root, { pathQuery: p.file })
  }

  return { busy, control, perform, open }
}

export function ProgramControls(props: ProgramProps) {
  const actions = useProgramActions(props)
  return (
    <ProgramActionBar key={props.p.revision} p={props.p} actions={actions}>
      {props.children}
    </ProgramActionBar>
  )
}

export function ProgramActionBar({
  p,
  actions,
  children
}: Omit<ProgramProps, 'workspace'> & { actions: ReturnType<typeof useProgramActions> }) {
  const t = useTranslate()
  const { busy, control, perform, open } = actions
  const canAutoStart = p.canAutoStart ?? !!p.file
  const active = programIsRunning(p) || !!p.next
  const independent = p.connection?.management === 'independent'
  const uncertain = p.recovery === 'unconfirmed'
  const detach = uncertain && p.connectionState?.status !== 'connected'
  const startServer = p.connection?.location === 'server' && !independent && !p.remoteSession
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5 [&>button]:max-w-full [&>button]:whitespace-normal [&>button]:h-auto [&>button]:min-h-6">
        {p.pendingLaunch ? (
          <Button
            variant="outline"
            type="button"
            size="xs"
            disabled={busy}
            onClick={control('confirm-stopped')}
          >
            {t('investment.programs.confirmStopped', 'I verified the previous local run stopped')}
          </Button>
        ) : active ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy}
            key="stop"
            onClick={control(independent || detach ? 'disconnect' : 'stop')}
          >
            {independent || detach
              ? t('investment.programs.disconnect', 'Disconnect')
              : p.remoteSession
                ? t('investment.programs.stopServer', 'Stop on server')
                : t('investment.programs.stop', 'Stop')}
          </Button>
        ) : (
          <Button
            key="start"
            type="button"
            size="xs"
            disabled={busy || (uncertain && !p.remoteSession)}
            onClick={control('start')}
          >
            {p.remoteSession
              ? t('investment.programs.checkServer', 'Reconnect')
              : independent
                ? t('investment.programs.connect', 'Connect')
                : p.paused
                  ? t('investment.programs.resume', 'Resume')
                  : t('investment.programs.start', 'Start')}
          </Button>
        )}
        {!active &&
          !uncertain &&
          !p.autoStart &&
          canAutoStart &&
          !p.remoteSession &&
          !startServer && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={control('start-and-enable')}
            >
              {independent
                ? t('investment.programs.connectAuto', 'Connect and auto-connect')
                : t('investment.programs.startAuto', 'Start and enable auto-start')}
            </Button>
          )}
        {p.file && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => void perform(open)}
          >
            {t('investment.programs.code', 'Open code')}
          </Button>
        )}
        {children}
        <Button
          type="button"
          role="switch"
          aria-checked={!!p.autoStart}
          size="xs"
          variant="ghost"
          className="ml-auto text-left wrap-anywhere"
          disabled={busy || (!p.autoStart && (!canAutoStart || uncertain))}
          onClick={control(
            p.autoStart
              ? 'disable-auto-start'
              : startServer
                ? 'start-and-enable'
                : 'enable-auto-start'
          )}
        >
          {independent
            ? t('investment.programs.autoConnect', 'Connect on launch')
            : startServer && !p.autoStart
              ? t('investment.programs.startAuto', 'Start and enable auto-start')
              : t('investment.programs.autoStart', 'Auto-start on launch')}
          <SwitchIndicator size="compact" checked={!!p.autoStart} />
        </Button>
        {(p.background || (p.backgroundAvailable && canAutoStart)) && (
          <Button
            type="button"
            role="switch"
            aria-checked={!!p.background}
            size="xs"
            variant="ghost"
            className="text-left wrap-anywhere"
            disabled={busy || (!p.background && uncertain)}
            onClick={control(p.background ? 'disable-background' : 'enable-background')}
          >
            {t('investment.programs.runBackground', 'Keep running after quit and resume at login')}
            <SwitchIndicator size="compact" checked={!!p.background} />
          </Button>
        )}
      </div>
      {!canAutoStart && (
        <p className="text-xs text-muted-foreground">
          {t(
            'investment.programs.fileRequired',
            'Start manually, or use a workspace executable or a direct script with supported options for auto-start.'
          )}
        </p>
      )}
    </>
  )
}
