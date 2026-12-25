import { ChevronRight } from 'lucide-react'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import type { Program } from '../../../../../shared/rpc-contract/program-params'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible'
import { SwitchIndicator } from '../../ui/switch'
import { ProgramCommand } from './ProgramCommand'
import type { ProgramActions } from './ProgramControls'

export function programRunOptionsSummary(p: Program, t: Translate): string {
  const parts: string[] = []
  if (p.autoStart && !p.paused) {
    parts.push(t('investment.programs.autoStartOnShort', 'Auto-start on'))
  } else if (p.autoStart && p.paused) {
    parts.push(t('investment.programs.paused', 'Paused'))
  }
  if (p.background) {
    parts.push(t('investment.programs.backgroundOnShort', 'Runs after quit'))
  }
  return parts.length
    ? parts.join(' · ')
    : t('investment.programs.autoStartOffShort', 'Manual start')
}

export function ProgramExecutionOptions({ p, actions }: { p: Program; actions: ProgramActions }) {
  const t = useTranslate()
  const { busy, control } = actions
  const canAutoStart = p.canAutoStart ?? !!p.file
  const uncertain = p.recovery === 'unconfirmed'
  const independent = p.connection?.management === 'independent'
  const startServer = p.connection?.location === 'server' && !independent && !p.remoteSession
  const rowClass =
    'flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60'

  return (
    <div className="divide-y divide-border/60">
      <button
        type="button"
        role="switch"
        aria-checked={!!p.autoStart}
        disabled={busy || (!p.autoStart && (!canAutoStart || uncertain))}
        onClick={control(
          p.autoStart
            ? 'disable-auto-start'
            : startServer
              ? 'start-and-enable'
              : 'enable-auto-start'
        )}
        className={rowClass}
      >
        <div className="min-w-0 space-y-0.5">
          <p className="text-xs font-medium text-foreground">
            {independent
              ? t('investment.programs.autoConnect', 'Connect on launch')
              : startServer && !p.autoStart
                ? t('investment.programs.startAuto', 'Start and enable auto-start')
                : t('investment.programs.autoStart', 'Auto-start on launch')}
          </p>
          <p className="text-2xs leading-relaxed text-muted-foreground">
            {!canAutoStart
              ? t(
                  'investment.programs.fileRequired',
                  'Start manually, or use a workspace executable or a direct script with supported options for auto-start.'
                )
              : t(
                  'investment.programs.autoStartDesc',
                  'Checks approved script files automatically before each launch.'
                )}
          </p>
        </div>
        <SwitchIndicator size="compact" checked={!!p.autoStart} />
      </button>

      {(p.background || (p.backgroundAvailable && canAutoStart)) && (
        <button
          type="button"
          role="switch"
          aria-checked={!!p.background}
          disabled={busy || (!p.background && uncertain)}
          onClick={control(p.background ? 'disable-background' : 'enable-background')}
          className={rowClass}
        >
          <p className="min-w-0 text-xs font-medium text-foreground">
            {t('investment.programs.runBackground', 'Keep running after quit and resume at login')}
          </p>
          <SwitchIndicator size="compact" checked={!!p.background} />
        </button>
      )}
    </div>
  )
}

export function ProgramOptionsDisclosure({
  p,
  actions,
  defaultOpen = false
}: {
  p: Program
  actions: ProgramActions
  defaultOpen?: boolean
}) {
  const t = useTranslate()
  return (
    <div className="overflow-hidden rounded-lg border border-border/60 bg-background/60">
      <Collapsible defaultOpen={defaultOpen}>
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="group flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-foreground">
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none group-data-[state=open]:rotate-90" />
              {t('investment.programs.runOptionsAndDetails', 'Run options & details')}
            </span>
            <span className="truncate text-2xs text-muted-foreground">
              {programRunOptionsSummary(p, t)}
            </span>
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="divide-y divide-border/60 border-t border-border/60">
            <ProgramExecutionOptions p={p} actions={actions} />
            <div className="px-3 py-2.5">
              <ProgramCommand p={p} />
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}
