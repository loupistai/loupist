import type { ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { linksToProgram } from '../../../../../shared/rpc-contract/program-params'
import { useTranslate } from '@/i18n/use-translate'
import type { InvestmentScope } from '../investment-state'
import { Button } from '../../ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import { SecuritySurface } from '../../ui/security-surface'
import { ProgramCommand, ProgramControls, ProgramStatus } from './ProgramControls'
import { ProgramTargetSummary, ProgramTargetNames, type ProgramTarget } from './ProgramTargets'
import { usePrograms } from '../../automations/workspace-automation-scope'
import { openWorkspaceAutomations } from '../../automations/open-workspace-automations'

export function LinkedPrograms({
  scope,
  target,
  children
}: {
  scope: InvestmentScope
  target: ProgramTarget
  children?: ReactNode
}) {
  const t = useTranslate()
  const workspace = scope.host === 'local' && scope.kind === 'project' ? scope.workspace : undefined
  const group = usePrograms(workspace)?.[0]
  const programs = group?.items?.filter((p) => linksToProgram(p, target.kind, target.id))
  if (!workspace || !programs?.length) {
    return children ?? null
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="toolbar" variant="ghost" className="max-w-full">
          {children}
          <span className="truncate">{t('investment.programs.title', 'My code')}</span>
          {programs.length === 1 ? <ProgramStatus p={programs[0]} /> : programs.length}
          <ChevronDown className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" wheelScroll className="w-96 max-w-[calc(100vw-2rem)]">
        <SecuritySurface>
          <div>
            <ProgramTargetNames selector={`id:${workspace}`} programs={programs}>
              <div className="max-h-96 divide-y divide-border overflow-auto scrollbar-sleek">
                {programs.map((p) => (
                  <div key={p.id} className="space-y-2 py-2 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <strong className="break-all text-xs">{p.name}</strong>
                      <ProgramStatus p={p} />
                    </div>
                    <ProgramTargetSummary targets={p.targets} />
                    <ProgramCommand p={p} />
                    <ProgramControls p={p} workspace={workspace}>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() =>
                          openWorkspaceAutomations({
                            page: 'list',
                            programs: { workspace, id: p.id }
                          })
                        }
                      >
                        {t('investment.programs.view', 'View in Automations')}
                      </Button>
                    </ProgramControls>
                  </div>
                ))}
              </div>
            </ProgramTargetNames>
          </div>
        </SecuritySurface>
      </PopoverContent>
    </Popover>
  )
}
