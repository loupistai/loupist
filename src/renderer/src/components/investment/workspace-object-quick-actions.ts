import { BookOpen, Info, LineChart, ListChecks, Wallet } from 'lucide-react'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { resolveInvestmentContextSnapshot } from './investment-context'
import { openWorkspaceObject } from './workspace-object-opener'
import { defaultChartRef } from './workspace-object-ref'
import type { CmdJQuickAction } from '../cmd-j/quick-actions'
import { getWorkspaceScopedActionAvailability } from '../cmd-j/quick-action-context'

export function getWorkspaceObjectQuickActions(): CmdJQuickAction[] {
  return [
    {
      id: 'open-chart',
      kind: 'action',
      title: translate('investment.cmdJ.openChart', 'Open Chart'),
      description: translate(
        'investment.cmdJ.openChartDesc',
        'Open a price chart in the active workspace.'
      ),
      icon: LineChart,
      verbKeywords: ['open chart', 'chart', 'price'],
      isAvailable: getWorkspaceScopedActionAvailability,
      run: async (ctx) => {
        const scope = resolveInvestmentContextSnapshot(useAppStore.getState())
        if (!scope) {
          return { status: 'unavailable', reason: 'no-active-workspace' }
        }
        openWorkspaceObject(scope, defaultChartRef(), 'focus', {
          kind: 'user',
          targetGroupId: ctx.activeGroupId ?? undefined
        })
        return { status: 'ok' }
      }
    },
    {
      id: 'open-knowledge',
      kind: 'action',
      title: translate('investment.cmdJ.openKnowledge', 'Open Knowledge'),
      description: translate(
        'investment.cmdJ.openKnowledgeDesc',
        'Explore the World graph and compare findings in Lens.'
      ),
      icon: BookOpen,
      verbKeywords: ['open knowledge', 'knowledge', 'world', 'graph', 'lens'],
      isAvailable: getWorkspaceScopedActionAvailability,
      run: async (ctx) => {
        const scope = resolveInvestmentContextSnapshot(useAppStore.getState())
        if (!scope) {
          return { status: 'unavailable', reason: 'no-active-workspace' }
        }
        openWorkspaceObject(
          scope,
          {
            kind: 'knowledge',
            objectId: 'knowledge',
            label: translate('investment.knowledge', 'Knowledge')
          },
          'focus',
          { kind: 'user', targetGroupId: ctx.activeGroupId ?? undefined }
        )
        return { status: 'ok' }
      }
    },
    {
      id: 'open-portfolio',
      kind: 'action',
      title: translate('investment.cmdJ.openPortfolio', 'Open Portfolio'),
      description: translate(
        'investment.cmdJ.openPortfolioDesc',
        'Open Portfolio holdings in the active workspace.'
      ),
      icon: Wallet,
      verbKeywords: ['open portfolio', 'portfolio', 'holdings'],
      isAvailable: getWorkspaceScopedActionAvailability,
      run: async (ctx) => {
        const scope = resolveInvestmentContextSnapshot(useAppStore.getState())
        if (!scope) {
          return { status: 'unavailable', reason: 'no-active-workspace' }
        }
        openWorkspaceObject(
          scope,
          {
            kind: 'portfolio',
            objectId: 'portfolio',
            label: translate('investment.portfolio', 'Portfolio')
          },
          'focus',
          { kind: 'user', targetGroupId: ctx.activeGroupId ?? undefined }
        )
        return { status: 'ok' }
      }
    },
    {
      id: 'open-watchlist',
      kind: 'action',
      title: translate('investment.cmdJ.openWatchlist', 'Open Watchlist'),
      description: translate(
        'investment.cmdJ.openWatchlistDesc',
        'Open Watchlist in the active workspace.'
      ),
      icon: ListChecks,
      verbKeywords: ['open watchlist', 'watchlist', 'symbols', 'watch'],
      isAvailable: getWorkspaceScopedActionAvailability,
      run: async (ctx) => {
        const scope = resolveInvestmentContextSnapshot(useAppStore.getState())
        if (!scope) {
          return { status: 'unavailable', reason: 'no-active-workspace' }
        }
        openWorkspaceObject(
          scope,
          {
            kind: 'watchlist',
            objectId: 'watch',
            label: translate('investment.watch', 'Watchlist')
          },
          'focus',
          { kind: 'user', targetGroupId: ctx.activeGroupId ?? undefined }
        )
        return { status: 'ok' }
      }
    },
    {
      id: 'show-source-details',
      kind: 'action',
      title: translate('investment.cmdJ.showSource', 'Show Source Details'),
      description: translate(
        'investment.cmdJ.showSourceDesc',
        'Open the right inspector on Source details.'
      ),
      icon: Info,
      verbKeywords: ['show source', 'source details', 'inspector', 'evidence'],
      isAvailable: getWorkspaceScopedActionAvailability,
      run: async () => {
        const store = useAppStore.getState()
        store.setRightSidebarTab('source-details')
        store.setRightSidebarOpen(true)
        return { status: 'ok' }
      }
    }
  ]
}
