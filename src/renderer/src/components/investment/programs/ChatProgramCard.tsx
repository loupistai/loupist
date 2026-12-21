import { useState } from 'react'
import { ChevronRight, Terminal } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import type { Program } from '../../../../../shared/rpc-contract/program-params'
import { Button } from '../../ui/button'
import { SecuritySurface } from '../../ui/security-surface'
import { NativeChatCardAvatar, NativeChatCardFrame } from '../../native-chat/NativeChatCardFrame'
import { ProgramCommand, ProgramControls, ProgramStatus } from './ProgramControls'
import { ProgramLogsPanel } from './ProgramLogsPanel'
import { ProgramTargetSummary } from './ProgramTargets'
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
  const [logsOpen, setLogsOpen] = useState(defaultLogsOpen)
  const selector = `id:${workspace}`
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
            <ProgramControls p={p} workspace={workspace}>
              <Button
                type="button"
                variant="ghost-muted-disclosure"
                size="xs"
                aria-expanded={logsOpen}
                onClick={() => setLogsOpen((open) => !open)}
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
            </ProgramControls>
          }
        >
          <div className="mt-2 space-y-2">
            <ProgramTargetSummary targets={p.targets} />
            <ProgramCommand p={p} />
            {p.next || p.last ? (
              <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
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
          </div>
        </NativeChatCardFrame>
      </div>
    </SecuritySurface>
  )
}
