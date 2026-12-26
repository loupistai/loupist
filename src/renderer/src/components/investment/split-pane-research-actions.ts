import { BookOpen, LineChart, ListChecks, Wallet, type LucideIcon } from 'lucide-react'
import { useAppStore } from '@/store'
import { resolveInvestmentContextSnapshot } from './investment-context'
import { openWorkspaceObject } from './workspace-object-opener'
import { defaultChartRef, type WorkspaceObjectRef } from './workspace-object-ref'

type SplitPaneResearchAction = {
  id: string
  icon: LucideIcon
  label: string
  shortcut: null
  onSelect: () => void
}

export function getSplitPaneResearchActions(
  groupId: string,
  t: (key: string, defaultValue: string) => string
): SplitPaneResearchAction[] {
  const openResearchObject = (ref: WorkspaceObjectRef): void => {
    const scope = resolveInvestmentContextSnapshot(useAppStore.getState())
    if (!scope) {
      return
    }
    openWorkspaceObject(scope, ref, 'focus', { kind: 'user', targetGroupId: groupId })
  }

  return [
    {
      id: 'chart',
      icon: LineChart,
      label: t('investment.tree.openChart', 'Open Chart'),
      shortcut: null,
      onSelect: () => openResearchObject(defaultChartRef(t))
    },
    {
      id: 'knowledge',
      icon: BookOpen,
      label: t('investment.knowledge', 'Knowledge'),
      shortcut: null,
      onSelect: () =>
        openResearchObject({
          kind: 'knowledge',
          objectId: 'knowledge',
          label: t('investment.knowledge', 'Knowledge')
        })
    },
    {
      id: 'portfolio',
      icon: Wallet,
      label: t('investment.portfolio', 'Portfolio'),
      shortcut: null,
      onSelect: () =>
        openResearchObject({
          kind: 'portfolio',
          objectId: 'portfolio',
          label: t('investment.portfolio', 'Portfolio')
        })
    },
    {
      id: 'watchlist',
      icon: ListChecks,
      label: t('investment.watch', 'Watchlist'),
      shortcut: null,
      onSelect: () =>
        openResearchObject({
          kind: 'watchlist',
          objectId: 'watch',
          label: t('investment.watch', 'Watchlist')
        })
    }
  ]
}
