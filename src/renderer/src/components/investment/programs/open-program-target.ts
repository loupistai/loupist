import { toast } from 'sonner'
import type { Translate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import { resolveInvestmentContextSnapshot } from '../investment-context'
import { openWorkspaceObject } from '../workspace-object-opener'
import { revealProgramWorkspace } from './ProgramControls'
import type { ProgramTarget } from './ProgramTargets'

export async function openProgramTarget(
  workspace: string,
  { kind, id }: ProgramTarget,
  label: string,
  t: Translate
): Promise<boolean> {
  if (kind === 'chart') {
    const assets = window.api.assets
    if (!assets) {
      throw new Error('unavailable')
    }
    const charts = await assets.chart({
      selector: `id:${workspace}`,
      objectId: 'list',
      command: { action: 'list' }
    })
    const chart = charts.summaries?.find((item) => item.id === id)
    if (!chart) {
      toast.error(
        t('investment.programs.missingChart', 'This chart is no longer saved in the workspace.')
      )
      return false
    }
  }
  revealProgramWorkspace(workspace)
  const scope = resolveInvestmentContextSnapshot(useAppStore.getState())
  if (!scope || scope.workspace !== workspace || scope.host !== 'local') {
    throw new Error('unavailable')
  }
  const result = openWorkspaceObject(
    scope,
    { kind, objectId: id, label, viewId: kind === 'portfolio' ? 'selection' : undefined },
    'focus',
    { kind: 'user' }
  )
  if (result.status === 'rejected') {
    throw new Error('unavailable')
  }
  return true
}
