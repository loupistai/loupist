import { useState } from 'react'
import { ChevronRight, Clock, FileCode2, RefreshCw, RotateCw, Terminal } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { Program } from '../../../../../shared/rpc-contract/program-params'
import { Badge } from '../../ui/badge'
import { Button } from '../../ui/button'
import { SecuritySurface } from '../../ui/security-surface'
import { NativeChatCardAvatar, NativeChatCardFrame } from '../../native-chat/NativeChatCardFrame'
import {
  programActionFlags,
  ProgramAttentionBanner,
  ProgramOptionsDisclosure,
  ProgramPrimaryAction,
  ProgramStatus,
  scriptDisplayPath,
  useProgramActions
} from './ProgramControls'
import { labels } from './ProgramForm'
import { ProgramLogsPanel } from './ProgramLogsPanel'
import { ProgramTargetCompactLine } from './ProgramTargetsDisclosure'
import { openChatObjectDrawer } from './chat-object-drawer-store'

export function ChatProgramCard({
  p,
  workspace,
  workspaceName,
  defaultLogsOpen = false
}: {
  p: Program
  workspace: string
  workspaceName: string
  defaultLogsOpen?: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const locale = useIntlLocale()
  const words = labels(t)
  const [logsOpen, setLogsOpen] = useState(defaultLogsOpen)
  const actions = useProgramActions({ p, workspace })
  const { busy, control, perform, open } = actions
  const selector = `id:${workspace}`
  const scriptPath = scriptDisplayPath(p)
  const { running, canApproveRestart, canRestart, showScheduledRun } = programActionFlags(p)
  const time = (ms: number) =>
    new Date(ms).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })

  return (
    <SecuritySurface>
      <div className="mt-3">
        <NativeChatCardFrame
          security
          avatar={
            <NativeChatCardAvatar>
              <Terminal className="size-4" aria-hidden />
            </NativeChatCardAvatar>
          }
          heading={
            <>
              {t('investment.programs.title', 'My code')} · {workspaceName}
            </>
          }
          title={p.name}
          status={<ProgramStatus p={p} />}
          footer={
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                {p.file ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void perform(open)}
                  >
                    {t('investment.programs.code', 'Open code')}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost-muted-disclosure"
                  size="xs"
                  aria-expanded={logsOpen}
                  onClick={() => setLogsOpen((openState) => !openState)}
                >
                  <ChevronRight
                    className={cn(
                      'size-3 transition-transform motion-reduce:transition-none',
                      logsOpen && 'rotate-90'
                    )}
                    aria-hidden
                  />
                  {t('investment.programs.logs', 'Logs')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    openChatObjectDrawer({
                      kind: 'program',
                      workspace,
                      programId: p.id,
                      workspaceName
                    })
                  }
                >
                  {t('investment.programs.details', 'Details')}
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {canRestart && !canApproveRestart ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={control('restart')}
                  >
                    <RotateCw className="size-3" aria-hidden />
                    {t('investment.programs.restart', 'Restart')}
                  </Button>
                ) : null}
                {showScheduledRun ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busy || running}
                    onClick={control('run')}
                  >
                    {t('investment.programs.run', 'Run now')}
                  </Button>
                ) : null}
                <ProgramPrimaryAction key={p.revision} p={p} actions={actions} prominent />
              </div>
            </div>
          }
        >
          <div className="mt-2 space-y-2.5">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-2xs text-muted-foreground">
              {p.mode ? (
                <Badge variant={p.mode === 'live' ? 'destructive' : 'secondary'} compact>
                  {words[p.mode]}
                </Badge>
              ) : null}
              <span className="inline-flex shrink-0 items-center gap-1 tabular-nums">
                {p.kind === 'scheduled' ? (
                  <Clock className="size-3 shrink-0" aria-hidden />
                ) : (
                  <RefreshCw className="size-3 shrink-0" aria-hidden />
                )}
                <span>
                  {p.kind === 'scheduled' && p.schedule
                    ? `${words.scheduled} · ${p.schedule}`
                    : words[p.kind]}
                </span>
              </span>
              {scriptPath ? (
                <span className="inline-flex min-w-0 max-w-full items-center gap-1 font-mono">
                  <FileCode2 className="size-3 shrink-0" aria-hidden />
                  <span className="truncate">{scriptPath}</span>
                </span>
              ) : null}
              <ProgramTargetCompactLine targets={p.targets} />
            </div>

            <ProgramAttentionBanner p={p} actions={actions} onOpenLogs={() => setLogsOpen(true)} />

            {p.next || p.last ? (
              <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums text-muted-foreground">
                {p.next ? (
                  <span>
                    {t('investment.programs.next', 'Next')} {time(p.next)}
                  </span>
                ) : null}
                {p.last ? (
                  <span>
                    {t('investment.programs.last', 'Last start')} {time(p.last.started)}
                  </span>
                ) : null}
                {p.last?.ended !== undefined ? (
                  <span>
                    {t('investment.programs.exit', 'Exit')}{' '}
                    {p.last.signal ?? p.last.exitCode ?? '—'}
                  </span>
                ) : null}
              </p>
            ) : null}

            {logsOpen ? (
              <div className="border-t border-border/60 pt-2">
                <ProgramLogsPanel selector={selector} program={p} compact enabled={logsOpen} />
              </div>
            ) : null}

            <ProgramOptionsDisclosure key={p.revision} p={p} actions={actions} />
          </div>
        </NativeChatCardFrame>
      </div>
    </SecuritySurface>
  )
}
