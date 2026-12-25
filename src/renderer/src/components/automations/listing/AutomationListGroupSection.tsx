import React from 'react'
import { useTranslate } from '@/i18n/use-translate'
import type { AutomationListGroup, AutomationListGroupId } from './automation-list-groups'
import type { AutomationListViewItem } from './automation-list-view'

const GROUP_LABELS: Record<AutomationListGroupId, { key: string; fallback: string }> = {
  attention: {
    key: 'auto.components.automations.listGroups.attention',
    fallback: 'Needs attention'
  },
  active: { key: 'auto.components.automations.listGroups.active', fallback: 'Active' },
  paused: { key: 'auto.components.automations.listGroups.paused', fallback: 'Paused' }
}

/** One labelled group of rows; the label names the group for screen readers too. */
export function AutomationListGroupSection({
  group,
  isFirst,
  renderItem
}: {
  group: AutomationListGroup
  isFirst: boolean
  renderItem: (item: AutomationListViewItem) => React.ReactNode
}): React.JSX.Element {
  const t = useTranslate()
  const labelId = `automation-list-group-${group.id}`
  const label = GROUP_LABELS[group.id]
  return (
    // Why: rows are buttons, not grid cells, so a labelled group (not rowgroup) carries the context.
    <div
      role="group"
      aria-labelledby={labelId}
      className={isFirst ? undefined : 'border-t border-border/50'}
    >
      <div
        id={labelId}
        className="sticky left-0 flex w-fit items-center gap-1.5 px-(--rail-page-gutter) pb-1.5 pt-3 text-2xs font-semibold uppercase tracking-wider text-muted-foreground"
      >
        <span>{t(label.key, label.fallback)}</span>
        <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 text-3xs font-medium tabular-nums text-muted-foreground">
          {group.items.length}
        </span>
      </div>
      <div className="divide-y divide-border/50">{group.items.map(renderItem)}</div>
    </div>
  )
}
