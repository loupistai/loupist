import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import { readBotsEnabled } from '@/lib/bot-catalog'
import { readBotGroups } from '@/lib/bot-group-catalog-snapshot'
import { botOfHomeWorkspace } from '../../../../shared/bots/bot-homes'
import { resolveInvestmentContextSnapshot } from './investment-context'
import { workspaceKey } from './investment-state'
import { matchesChartScope } from './use-saved-charts'
import { openWorkspaceObject } from './workspace-object-opener'

function activeProject(state: AppState, includeAutomations = false) {
  const scope = resolveInvestmentContextSnapshot(state, includeAutomations)
  return scope?.kind === 'project' &&
    scope.host === 'local' &&
    !(readBotsEnabled() && botOfHomeWorkspace(readBotGroups(), scope.workspace))
    ? scope
    : null
}

export function registerChartRevealIpcBridge(unsubs: (() => void)[]): void {
  const api = window.api.assets
  if (!api) {
    return
  }
  let stopped = false
  const stop = api.onChartChanged(
    async ({ workspace, scopeKey, objectRef, reveal, summary, templateVersion }) => {
      if (!reveal || templateVersion !== undefined) {
        return
      }
      const { sessionId, reply } = reveal
      const expired = () => reply && Date.now() >= reply.expiresAt
      const scope = activeProject(useAppStore.getState(), true)
      if (!scope || scope.workspace !== workspace || expired()) {
        return
      }
      const verified = await matchesChartScope(api, scope, scopeKey).catch(() => false)
      if (stopped || expired() || !verified) {
        return
      }
      const state = useAppStore.getState()
      const sourceGroupId = sessionId
        ? state.unifiedTabsByWorktree[workspace]?.find((tab) => tab.entityId === sessionId)?.groupId
        : state.activeGroupIdByWorktree[workspace]
      const placement = sourceGroupId
        ? openWorkspaceObject(
            scope,
            {
              kind: 'chart',
              objectId: objectRef.id,
              revision: reveal.revision,
              label: summary?.name
            },
            'reveal',
            sessionId
              ? { kind: 'agent', sessionId, sourceGroupId }
              : { kind: 'local-cli', sourceGroupId },
            (latest) => {
              const live = activeProject(latest, true)
              return (
                !!live &&
                workspaceKey(live) === workspaceKey(scope) &&
                live.chartDirectory === scope.chartDirectory
              )
            }
          )
        : ({ status: 'rejected', reason: 'invalid-origin' } as const)
      if (reply) {
        api.replyChartPlacement(reply.requestId, placement)
      }
    }
  )
  unsubs.push(() => {
    stopped = true
    stop()
  })
}
