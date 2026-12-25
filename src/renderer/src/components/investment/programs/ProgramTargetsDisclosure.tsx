import { ChartCandlestick, ChevronRight, Link2, Wallet } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type { Definition } from '../../../../../shared/rpc-contract/program-params'
import { Button } from '../../ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible'
import { ProgramTargets, useProgramTargetLabel, type ProgramTarget } from './ProgramTargets'

type Targets = NonNullable<Definition['targets']>
const empty: Targets = []
const targetKey = (target: ProgramTarget) => `${target.kind}:${target.id}`

export function ProgramTargetCompactLine({ targets = empty }: { targets?: Targets }) {
  const resolveLabel = useProgramTargetLabel()
  if (!targets.length) {
    return null
  }
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
      <Link2 className="size-3 shrink-0" aria-hidden />
      <span className="truncate">{resolveLabel(targets[0], 0)}</span>
      {targets.length > 1 ? (
        <span className="shrink-0 tabular-nums">+{targets.length - 1}</span>
      ) : null}
    </span>
  )
}

export function ProgramTargetsDisclosure({
  selector,
  targets = empty,
  disabled,
  onSave,
  openTarget
}: {
  selector: string
  targets?: Targets
  disabled: boolean
  onSave: (targets: Targets) => void
  openTarget: (target: ProgramTarget, name: string) => void
}) {
  const resolveLabel = useProgramTargetLabel()
  const t = useTranslate()
  if (!targets.length) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-3 py-2 text-xs text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Link2 className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">
            {t('investment.programs.noLinkedTargets', 'No linked charts or portfolios')}
          </span>
        </span>
        <ProgramTargets
          selector={selector}
          value={targets}
          disabled={disabled}
          onSave={onSave}
          compact
        />
      </div>
    )
  }
  const preview = targets
    .slice(0, 2)
    .map((target, i) => resolveLabel(target, i))
    .join(', ')
  return (
    <div className="overflow-hidden rounded-lg border border-border/60 bg-background/60">
      <Collapsible>
        <div className="flex items-center justify-between gap-2 px-3 py-1.5">
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className="group flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm py-0.5 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none group-data-[state=open]:rotate-90" />
              <Link2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="shrink-0 font-medium text-foreground">
                {t('investment.programs.linkedTargets', 'Linked targets')}
              </span>
              <span className="inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-muted px-1.5 text-2xs font-medium tabular-nums text-muted-foreground">
                {targets.length}
              </span>
              <span className="hidden min-w-0 truncate text-muted-foreground @md:inline">
                {preview}
              </span>
            </button>
          </CollapsibleTrigger>
          <ProgramTargets
            selector={selector}
            value={targets}
            disabled={disabled}
            onSave={onSave}
            compact
          />
        </div>
        <CollapsibleContent>
          <div className="border-t border-border/60 px-3 py-2.5">
            <div className="scrollbar-sleek flex max-h-44 flex-wrap gap-1.5 overflow-y-auto">
              {targets.map((target, i) => {
                const Icon = target.kind === 'chart' ? ChartCandlestick : Wallet
                const label = resolveLabel(target, i)
                return (
                  <Button
                    key={targetKey(target)}
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={disabled}
                    className="max-w-full"
                    onClick={() => openTarget(target, label)}
                  >
                    <Icon className="size-3" aria-hidden />
                    <span className="truncate">{label}</span>
                  </Button>
                )
              })}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}
