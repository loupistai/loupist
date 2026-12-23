import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import { readBotsEnabled } from '@/lib/bot-catalog'
import { readBotGroups } from '@/lib/bot-group-catalog-snapshot'
import { botOfHomeWorkspace } from '../../../../shared/bots/bot-homes'
import type { ChartNotice } from '../../../../shared/chart'
import type { DesktopAssets } from '../../../../shared/desktop-assets'
import { resolveInvestmentContextSnapshot, resolveReferencedProject } from './investment-context'
import { workspaceKey } from './investment-state'
import { linkedChartView } from './linked-chart'
import { matchesChartScope } from './use-saved-charts'
import { openWorkspaceObject, type OpenWorkspaceObjectResult } from './workspace-object-opener'

function target(state: AppState, { workspace, reveal }: ChartNotice) {
  const scope = resolveInvestmentContextSnapshot(state, true)
  if (!scope || scope.host !== 'local') {
    return null
  }
  if (scope.kind === 'project') {
    if (
      scope.workspace !== workspace ||
      (readBotsEnabled() && botOfHomeWorkspace(readBotGroups(), workspace))
    ) {
      return null
    }
    return {
      scope,
      project: scope,
      viewId: undefined,
      sessionId: reveal?.linked ? undefined : reveal?.sessionId
    }
  }
  const linked = reveal?.linked
  const source = scope.agent?.investmentSource
  const viewId = linkedChartView(scope)
  if (
    !viewId ||
    !linked ||
    !reveal?.sessionId ||
    scope.owner !== linked.botId ||
    source?.workspace !== workspace ||
    source.selectedAt !== linked.selectedAt ||
    source.fingerprint !== linked.fingerprint
  ) {
    return null
  }
  const project = resolveReferencedProject(state, workspace)
  return project?.host === 'local' ? { scope, project, viewId, sessionId: reveal.sessionId } : null
}

const mismatch = { status: 'rejected', reason: 'scope-mismatch' } as const

export async function placeChart(
  api: Pick<DesktopAssets, 'chart'>,
  notice: ChartNotice,
  stopped: () => boolean
): Promise<OpenWorkspaceObjectResult> {
  const { reveal, scopeKey, objectRef, summary } = notice
  const expired = () => stopped() || !!(reveal?.reply && Date.now() >= reveal.reply.expiresAt)
  const original = target(useAppStore.getState(), notice)
  if (
    !original ||
    expired() ||
    notice.templateVersion !== undefined ||
    !(await matchesChartScope(api, original.project, scopeKey))
  ) {
    return mismatch
  }

  const state = useAppStore.getState()
  const placement = target(state, notice)
  const sameProject = (next: ReturnType<typeof target>) =>
    !!next &&
    workspaceKey(next.project) === workspaceKey(original.project) &&
    next.project.chartDirectory === original.project.chartDirectory
  if (!placement || !sameProject(placement) || expired()) {
    return mismatch
  }
  const { scope, viewId, sessionId } = placement
  const sourceGroupId = sessionId
    ? state.unifiedTabsByWorktree[scope.workspace]?.find((tab) => tab.entityId === sessionId)
        ?.groupId
    : state.activeGroupIdByWorktree[scope.workspace]
  if (!sourceGroupId) {
    return { status: 'rejected', reason: 'invalid-origin' }
  }
  return openWorkspaceObject(
    scope,
    {
      kind: 'chart',
      objectId: objectRef.id,
      revision: reveal?.revision,
      label: summary?.name,
      viewId
    },
    'reveal',
    sessionId ? { kind: 'agent', sessionId, sourceGroupId } : { kind: 'local-cli', sourceGroupId },
    (latest) => {
      const live = target(latest, notice)
      return (
        !!live &&
        !expired() &&
        sameProject(live) &&
        workspaceKey(live.scope) === workspaceKey(scope)
      )
    }
  )
}

export function registerChartRevealIpcBridge(unsubs: (() => void)[]): void {
  const api = window.api.assets
  if (!api) {
    return
  }
  let stopped = false
  const stop = api.onChartChanged(async (notice) => {
    if (!notice.reveal) {
      return
    }
    const { reply } = notice.reveal
    const result = await placeChart(api, notice, () => stopped).catch(() => mismatch)
    if (reply) {
      api.replyChartPlacement(reply.requestId, result)
    }
  })
  unsubs.push(() => {
    stopped = true
    stop()
  })
}
