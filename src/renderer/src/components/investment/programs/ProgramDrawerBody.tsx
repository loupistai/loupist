import { ArrowUpRight, Loader2, Terminal, X } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { Program } from '../../../../../shared/rpc-contract/program-params'
import { usePrograms } from '../../automations/workspace-automation-scope'
import { openWorkspaceAutomations } from '../../automations/open-workspace-automations'
import { Button } from '../../ui/button'
import { SecuritySurface } from '../../ui/security-surface'
import { SheetTitle } from '../../ui/sheet'
import {
  ProgramCommand,
  ProgramControls,
  ProgramStatus,
  programWorkspaceInfo,
  useProgramActions
} from './ProgramControls'
import { ProgramLogsPanel } from './ProgramLogsPanel'
import { ProgramTargetChips, ProgramTargetNames } from './ProgramTargets'
import { openProgramTarget } from './open-program-target'
import type {
  ChatObjectDrawerCloseOptions,
  ChatObjectDrawerTarget
} from './chat-object-drawer-store'

type ProgramTarget = Extract<ChatObjectDrawerTarget, { kind: 'program' }>

function ProgramDrawerContent({
  program,
  workspace,
  onClose
}: {
  program: Program
  workspace: string
  onClose: (options?: ChatObjectDrawerCloseOptions) => void
}): React.JSX.Element {
  const t = useTranslate()
  const locale = useIntlLocale()
  const { busy, perform } = useProgramActions({ p: program, workspace })
  const selector = `id:${workspace}`
  const time = (ms: number) =>
    new Date(ms).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border/60 bg-muted/20 p-3">
        <ProgramControls p={program} workspace={workspace} />
      </div>

      {program.next || program.last ? (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {program.next ? (
            <span>
              {t('investment.programs.next', 'Next')} {time(program.next)}
            </span>
          ) : null}
          {program.last ? (
            <span>
              {t('investment.programs.last', 'Last start')} {time(program.last.started)}
            </span>
          ) : null}
          {program.last?.ended !== undefined ? (
            <span>
              {t('investment.programs.exit', 'Exit')}{' '}
              {program.last.signal ?? program.last.exitCode ?? '—'}
            </span>
          ) : null}
        </div>
      ) : null}

      {program.targets?.length ? (
        <section className="space-y-2">
          <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t('investment.programs.linkedTargets', 'Linked targets')}
          </h3>
          <ProgramTargetNames selector={selector} programs={[program]}>
            <div className="flex flex-wrap items-center gap-1.5">
              <ProgramTargetChips
                targets={program.targets}
                disabled={busy}
                open={(target, label) =>
                  void perform(async () => {
                    if (await openProgramTarget(workspace, target, label, t)) {
                      onClose({ restoreFocus: false })
                    }
                  })
                }
              />
            </div>
          </ProgramTargetNames>
        </section>
      ) : null}

      <section className="space-y-2">
        <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
          {t('investment.programs.commandDetails', 'Command')}
        </h3>
        <ProgramCommand p={program} />
      </section>

      <section className="border-t border-border/60 pt-4">
        <ProgramLogsPanel selector={selector} program={program} />
      </section>
    </div>
  )
}

export function ProgramDrawerBody({
  target,
  onClose,
  initialProgram
}: {
  target: ProgramTarget
  onClose: (options?: ChatObjectDrawerCloseOptions) => void
  initialProgram?: Program
}): React.JSX.Element {
  const t = useTranslate()
  const groups = usePrograms(initialProgram ? undefined : target.workspace)
  const group = groups?.[0]
  const program = initialProgram ?? group?.items?.find((item) => item.id === target.programId)
  const workspaceName =
    target.workspaceName ?? programWorkspaceInfo(target.workspace)?.name ?? target.workspace
  const loading = !initialProgram && (!group || (!group.items && !group.failed))
  const failed = !initialProgram && Boolean(group?.failed)

  return (
    <SecuritySurface>
      <div className="flex h-full min-h-0 flex-col bg-dialog-surface text-foreground">
        <header className="flex items-start justify-between gap-3 border-b border-border/60 px-4 py-3 pr-[max(1rem,var(--window-controls-width,0px))]">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-w-0 items-center gap-1.5 text-2xs font-medium text-muted-foreground">
              <Terminal className="size-3 shrink-0" aria-hidden />
              <span className="truncate">
                {t('investment.programs.title', 'My code')} · {workspaceName}
              </span>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
              <SheetTitle className="min-w-0">
                <span className="block truncate">
                  {program?.name ?? t('investment.programs.title', 'My code')}
                </span>
              </SheetTitle>
              {program ? <ProgramStatus p={program} /> : null}
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => onClose()}
            aria-label={t('investment.programs.closeDrawer', 'Close')}
          >
            <X />
          </Button>
        </header>

        <div className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {loading ? (
            <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
              {t('investment.programs.loading', 'Loading…')}
            </p>
          ) : failed ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-2 text-xs text-destructive"
            >
              <span>{t('investment.programs.linkFailed', 'Could not load programs.')}</span>
              {group?.retry ? (
                <Button type="button" variant="outline" size="xs" onClick={group.retry}>
                  {t('investment.programs.tryAgain', 'Try again')}
                </Button>
              ) : null}
            </div>
          ) : !program ? (
            <p role="status" className="text-xs text-muted-foreground">
              {t(
                'investment.programs.missing',
                'This program is no longer registered in this workspace.'
              )}
            </p>
          ) : (
            <ProgramDrawerContent
              program={program}
              workspace={target.workspace}
              onClose={onClose}
            />
          )}
        </div>

        <footer className="flex items-center justify-end border-t border-border/60 px-4 py-3">
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => {
              onClose({ restoreFocus: false })
              openWorkspaceAutomations({
                page: 'list',
                programs: { workspace: target.workspace, id: target.programId }
              })
            }}
          >
            {t('investment.programs.openInAutomations', 'Open in Automations')}
            <ArrowUpRight className="size-3.5" aria-hidden />
          </Button>
        </footer>
      </div>
    </SecuritySurface>
  )
}
