import { useTranslate } from '@/i18n/use-translate'
import { useAppStore } from '@/store'
import type { Tab } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import SortableTab from '../tab-bar/terminal-tabs/SortableTab'
import type { SortableTabProps } from '../tab-bar/terminal-tabs/sortable-tab-props'
import type { TabBarItemActions } from '../tab-bar/model/use-tab-bar-item-actions'
import { localizedWorkspaceObjectKindLabel, parseInvestmentEntityId } from './workspace-object-ref'
import { WorkspaceObjectIcon } from './workspace-object-icons'

type Props = Omit<
  SortableTabProps,
  'tab' | 'agent' | 'isExpanded' | 'onActivate' | 'onToggleExpand'
> & { item: Tab; actions: TabBarItemActions }

export function InvestmentTab({ item, actions, ...props }: Props) {
  const t = useTranslate()
  const parsed = parseInvestmentEntityId(item.entityId)
  const displayRevision = parsed?.ref.revision
  const baseLabel =
    (!item.customLabel &&
      localizedWorkspaceObjectKindLabel(parsed?.ref.kind, t, parsed?.ref.objectId)) ||
    item.label
  const title = displayRevision
    ? `${baseLabel} · ${t('investment.chart.status.snapshot', 'Snapshot')}`
    : baseLabel
  return (
    <SortableTab
      {...props}
      tab={{
        id: item.id,
        worktreeId: item.worktreeId,
        title,
        customTitle: item.customLabel,
        color: item.color
      }}
      agent={null}
      isExpanded={false}
      onActivate={actions.activateFile}
      onClose={actions.closeFile}
      onSetCustomTitle={(id, label) => useAppStore.getState().setTabCustomLabel(id, label)}
      onSetTabColor={(id, color) => useAppStore.getState().setUnifiedTabColor(id, color)}
      onToggleExpand={() => {}}
      canSplitTerminal={false}
      identityIcon={<WorkspaceObjectIcon kind={parsed?.ref.kind} className="size-3.5" />}
    />
  )
}
