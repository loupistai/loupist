import type { Translate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import { resolveInvestmentContextSnapshot } from './investment-context'
import { openWorkspaceObject } from './workspace-object-opener'
import { defaultChartRef } from './workspace-object-ref'

export type LoupistTabCreateMenuOptionKind =
  | 'open-chart'
  | 'open-knowledge'
  | 'open-portfolio'
  | 'open-watchlist'

export type LoupistTabCreateMenuOptionEntry = {
  id: string
  kind: LoupistTabCreateMenuOptionKind
  keywords: readonly string[]
  label: string
}

export function createLoupistTabCreateMenuOptions(t: Translate): LoupistTabCreateMenuOptionEntry[] {
  return [
    {
      id: 'open-chart',
      kind: 'open-chart',
      label: t('investment.tree.openChart', 'Open Chart'),
      keywords: [
        t('investment.kw.chart', 'chart'),
        t('investment.kw.ticker', 'ticker'),
        t('investment.kw.price', 'price')
      ]
    },
    {
      id: 'open-knowledge',
      kind: 'open-knowledge',
      label: t('investment.knowledge', 'Knowledge'),
      keywords: [
        t('investment.kw.knowledge', 'knowledge'),
        t('investment.kw.world', 'world'),
        t('investment.kw.graph', 'graph'),
        t('investment.kw.notes', 'notes'),
        t('investment.kw.lens', 'lens')
      ]
    },
    {
      id: 'open-portfolio',
      kind: 'open-portfolio',
      label: t('investment.portfolio', 'Portfolio'),
      keywords: [
        t('investment.kw.portfolio', 'portfolio'),
        t('investment.kw.holdings', 'holdings'),
        t('investment.kw.positions', 'positions')
      ]
    },
    {
      id: 'open-watchlist',
      kind: 'open-watchlist',
      label: t('investment.watch', 'Watchlist'),
      keywords: [
        t('investment.kw.watchlist', 'watchlist'),
        t('investment.kw.watch', 'watch'),
        t('investment.kw.symbols', 'symbols')
      ]
    }
  ]
}

export function handleLoupistTabCreateMenuOption(
  kind: string,
  resolvedGroupId: string,
  t: Translate
): boolean {
  if (
    kind !== 'open-chart' &&
    kind !== 'open-knowledge' &&
    kind !== 'open-portfolio' &&
    kind !== 'open-watchlist'
  ) {
    return false
  }
  const scope = resolveInvestmentContextSnapshot(useAppStore.getState())
  if (!scope) {
    return true
  }
  const emptyChart = defaultChartRef(t)
  const refMap = {
    'open-chart': {
      ...emptyChart,
      kind: 'chart' as const
    },
    'open-knowledge': {
      kind: 'knowledge' as const,
      objectId: 'knowledge',
      label: t('investment.knowledge', 'Knowledge')
    },
    'open-portfolio': {
      kind: 'portfolio' as const,
      objectId: 'portfolio',
      label: t('investment.portfolio', 'Portfolio')
    },
    'open-watchlist': {
      kind: 'watchlist' as const,
      objectId: 'watch',
      label: t('investment.watch', 'Watchlist')
    }
  }
  openWorkspaceObject(scope, refMap[kind], 'focus', {
    kind: 'user',
    targetGroupId: resolvedGroupId
  })
  return true
}
