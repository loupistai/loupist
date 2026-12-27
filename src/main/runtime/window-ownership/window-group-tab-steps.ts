import { EDITOR_KINDS } from '../../../shared/workspace-layout/editor-tabs/workspace-layout-workspace-move'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'

/** Steps that keep `tabIds` in order, the first after `afterTabId` (null: first; absent: at the end). */
export function moveSteps(tabIds: readonly string[], afterTabId?: string | null) {
  return tabIds.map((tabId, index) => {
    const after = index === 0 ? afterTabId : tabIds[index - 1]
    return after === undefined
      ? { tabId, index: Number.MAX_SAFE_INTEGER }
      : { tabId, index: Number.MAX_SAFE_INTEGER, afterTabId: after }
  })
}

/** A group shows one tab per file and kind; such a tab cannot join it and stays where it is. */
export function joinable(
  layout: WorkspaceLayout,
  groupId: string,
  tabIds: readonly string[]
): string[] {
  const shown = new Set<string>()
  for (const id of layout.groups.find((group) => group.id === groupId)?.tabOrder ?? []) {
    const tab = layout.tabs.find((candidate) => candidate.id === id)
    if (tab && EDITOR_KINDS.has(tab.kind)) {
      shown.add(`${tab.kind}\0${tab.entityId}`)
    }
  }
  return tabIds.filter((id) => {
    const tab = layout.tabs.find((candidate) => candidate.id === id)
    if (!tab || !EDITOR_KINDS.has(tab.kind)) {
      return true
    }
    const key = `${tab.kind}\0${tab.entityId}`
    if (shown.has(key)) {
      return false
    }
    shown.add(key)
    return true
  })
}
