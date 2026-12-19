import type { AutomationListItem } from '../../shared/automations/ownership/automation-list-scope'
import type { AutomationOwnerPrecondition } from '../../shared/automations/ownership/automation-owner-precondition'
const ORPHAN_HOST_LABEL = 'orphan (no host can run this automation)'

export function formatOwnerSelector(selector: AutomationOwnerPrecondition['selector']): string {
  if (selector.kind === 'ssh') {
    return `ssh:${selector.targetId} (generation ${selector.targetGeneration})`
  }
  return selector.kind === 'orphan' ? ORPHAN_HOST_LABEL : 'self'
}

export function formatListItemSelector(item: AutomationListItem): string {
  const selector = item.selector
  if (selector.kind === 'ssh') {
    return `ssh:${selector.targetId} (generation ${selector.targetGeneration})`
  }
  return selector.kind === 'orphan' ? `orphan — ${selector.issue}` : 'self'
}
