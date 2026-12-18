import { useAppStore } from '@/store'
import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'
import type { LensInspectorTab } from './LensSources'
import { workspaceKey, type InvestmentScope } from './investment-state'
import type { WorldExplorerState } from './world-canvas/world-explorer-state'
import type { LensComparisonSeed } from './world-canvas/WorldInspectorPanel'

export type KnowledgeNavigation = {
  seed?: LensComparisonSeed
  world?: WorldExplorerState
  forceGraph?: boolean
  lens?: {
    selection?: string
    previous: string[]
    nextPages: string[]
    inspector: LensInspectorTab
    collapsed: boolean
    citation?: { id: string }
  }
}

// Only the active pane mounts. Keep navigation in this window for the lifetime of its tab.
const tabs = new Map<string, KnowledgeNavigation>()
export function knowledgeNavigation(scope: InvestmentScope, tabId: string) {
  return tabs.get(JSON.stringify([workspaceKey(scope), tabId]))
}

export function rememberKnowledgeTab(
  scope: InvestmentScope,
  tabId: string,
  patch: KnowledgeNavigation
) {
  const key = JSON.stringify([workspaceKey(scope), tabId])
  if (!tabs.has(key)) {
    const live = () =>
      useAppStore.getState().unifiedTabsByWorktree[scope.workspace]?.some((tab) => tab.id === tabId)
    if (!live()) {
      return
    }
    let unsubscribe: (() => void) | undefined
    const release = () => {
      tabs.delete(key)
      stop()
      unsubscribe?.()
    }
    const stop = subscribeAppStoreKeys(['unifiedTabsByWorktree'], () => {
      if (!live()) {
        release()
      }
    })
    unsubscribe = globalThis.window?.api?.loupist?.subscribe((notice) => {
      if (notice.workspace === scope.workspace && notice.revoked) {
        release()
      }
    })
  }
  tabs.set(key, { ...tabs.get(key), ...patch })
}
