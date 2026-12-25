import type { SetupTrustMismatch } from '../../../../../shared/worktree/create-types'
import type { RuntimeEnvironmentSshBucket } from '../../../store/slices/ssh/runtime-environment-ssh'
import React, { useRef } from 'react'
import { RailPageBody, RAIL_PAGE_GUTTER_X, RailPageScroll } from '@/components/rail-page/RailPage'
import { RailPageToolbar } from '@/components/rail-page/RailPageToolbar'
import type { AutomationRun } from '../../../../../shared/automations/history/automation-run'
import type {
  ExternalAutomationAction,
  ExternalAutomationJob,
  ExternalAutomationManager
} from '../../../../../shared/automations/external/external-automation'

import type { SshConnectionState } from '../../../../../shared/remote-runtime/ssh/ssh-types'
import type { ProjectHostSetup } from '../../../../../shared/project/project-types'
import type { Repo } from '../../../../../shared/repository/repo-types'
import type { Worktree } from '../../../../../shared/worktree/types'
import type { RuntimeEnvironmentStatus } from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import type { AutomationRowAction } from '../hosts/automation-captured-owner'
import type { AutomationHostTarget } from '../hosts/automation-host-client'
import {
  createAutomationListEnterHandler,
  getAutomationListArrowNavigationTarget,
  type AutomationListArrowKey
} from './automation-list-keyboard-navigation'
import type { AutomationListRow } from './automation-list-row-identity'
import type { AutomationPaneTab } from '../automation-page-state'
import { AutomationListFilterPills } from './AutomationListFilterMenu'
import {
  isAutomationListFilterActive,
  type AutomationListFilter,
  type AutomationListSort,
  type AutomationListSortField,
  type AutomationListViewItem
} from './automation-list-view'
import {
  type AutomationHostFilter,
  automationHostFilterStableKey
} from '../../../../../shared/automations/ownership/automation-host-filter'
import type { AutomationTemplate } from '../authoring/automation-templates'
import type { ExternalAutomationScope } from '../external/external-automation-scope-client'
import {
  AutomationHostFilterNotice,
  AutomationHostLoadSummary
} from '../hosts/AutomationHostFilterNotice'
import { AutomationListEmptyView } from './AutomationListEmptyView'
import { AutomationsListTableContent } from './AutomationsListTableContent'
import {
  offersAutomationTemplates,
  resolveAutomationListEmptyState
} from './automation-list-empty-state'
import type { AutomationListSearchCounts } from './use-automation-list-search'
import { automationHostFilterMenu } from '../hosts/automation-host-filter-entries'
import type { AutomationHostCatalogView } from '../hosts/use-automation-host-catalog'
import type { AutomationHostRecoveryAction } from '../hosts/automation-host-status-descriptors'
import type { AutomationHostCatalogEntry } from '../hosts/automation-host-catalog-types'
import { useAutomationListFocusRecovery } from './use-automation-list-focus-recovery'
import { useTranslate } from '@/i18n/use-translate'
import { AutomationTemplateEmptyState } from '../authoring/AutomationTemplateEmptyState'
import { AutomationListSummaryBar } from './AutomationListSummaryBar'
import { AutomationListToolbar } from './AutomationListToolbar'
import { useAutomationListGroups } from './use-automation-list-groups'
import { useScrolledUnder } from '@/lib/list-interaction/use-scrolled-under'
import { AUTOMATIONS_FLUSH_TABS_CLASS } from '../use-automations-list-chrome'

const EMPTY_AUTOMATION_RUNS: ReadonlyMap<string, AutomationRun> = new Map()
export type AutomationsListPanelProps = {
  scopeControl?: React.ReactNode
  programs?: React.ReactNode
  tabs: React.ReactNode
  notice: React.ReactNode
  hasListItems: boolean
  hasFilteredListItems: boolean
  listSearchQuery: string
  isListSearchQueryTooLarge: boolean
  onListSearchQueryChange: (query: string) => void
  listFilter: AutomationListFilter
  onListFilterChange: (filter: AutomationListFilter) => void
  searchCounts: AutomationListSearchCounts
  hostCatalog: AutomationHostCatalogView
  /** "Couldn't check {{host}}", below the host notices; given the toolbar as its focus fallback. */
  uncheckedHostsLine: (focusFallbackRef: React.RefObject<HTMLElement | null>) => React.ReactNode
  onSelectHost: (filter: AutomationHostFilter) => void
  onRecoverHost: (
    action: AutomationHostRecoveryAction,
    entry?: AutomationHostCatalogEntry | null
  ) => void
  /** Both collections as one list in render order; the sort spans local and external rows. */
  sortedListItems: readonly AutomationListViewItem[]
  listSort: AutomationListSort | null
  onListSortChange: (field: AutomationListSortField) => void
  selectedRowKey: string | null
  selectedExternalKey: string | null
  relativeNow: number
  repoMap: ReadonlyMap<string, Repo>
  worktreeMap: ReadonlyMap<string, Worktree>
  repoForRow?: (row: AutomationListRow) => Repo | undefined
  worktreeForRow?: (row: AutomationListRow, repo: Repo | undefined) => Worktree | undefined
  projectHostSetups: readonly ProjectHostSetup[]
  sshConnectionStates: ReadonlyMap<string, Pick<SshConnectionState, 'status'>>
  sshStateByEnvironment?: ReadonlyMap<string, RuntimeEnvironmentSshBucket>
  runtimeStatusByEnvironmentId: ReadonlyMap<string, RuntimeEnvironmentStatus>
  hostTargetFor: (row: AutomationListRow) => AutomationHostTarget | null
  hostLabelById?: ReadonlyMap<string, string>
  isActionEnabled: (row: AutomationListRow, action: AutomationRowAction) => boolean
  needsMigration?: (row: AutomationListRow) => boolean
  externalActionKey: string | null
  selectAutomationRow: (rowKey: string | null) => void
  selectExternalKey: (externalKey: string | null) => void
  setActivePaneTab: (tab: AutomationPaneTab) => void
  runNow: (row: AutomationListRow) => void
  openEditDialog: (row: AutomationListRow) => void
  toggleAutomation: (row: AutomationListRow) => void
  reviewSkippedSetup?: (row: AutomationListRow, content: SetupTrustMismatch) => void
  requestDeleteAutomation: (row: AutomationListRow) => void
  requestExternalAction: (
    manager: ExternalAutomationManager,
    job: ExternalAutomationJob,
    action: ExternalAutomationAction,
    scope: ExternalAutomationScope
  ) => void
  openCreateDialog: (template?: AutomationTemplate) => void
  onOpenDetail: () => void
}

export function AutomationsListPanel(props: AutomationsListPanelProps): React.JSX.Element {
  const t = useTranslate()
  const {
    tabs,
    hasListItems,
    hasFilteredListItems,
    listSearchQuery,
    isListSearchQueryTooLarge,
    onListSearchQueryChange,
    listFilter,
    onListFilterChange,
    searchCounts,
    hostCatalog,
    uncheckedHostsLine,
    onSelectHost,
    onRecoverHost,
    selectAutomationRow,
    selectExternalKey,
    setActivePaneTab,
    openCreateDialog,
    onOpenDetail
  } = props
  const listRef = useRef<HTMLDivElement>(null)
  // Use the Filters toolbar as focus fallback now that it owns host controls.
  const toolbarRef = useRef<HTMLDivElement>(null)
  const pendingKeyboardScrollRef = useRef(false)
  const [sentinel, scrolledUnder] = useScrolledUnder()
  const { groups, showHost, orderedItems } = useAutomationListGroups({
    sortedListItems: props.sortedListItems,
    needsMigration: props.needsMigration,
    repoForRow: props.repoForRow,
    repoMap: props.repoMap,
    hostLabelById: props.hostLabelById
  })
  const rowKeys = React.useMemo(
    () => orderedItems.filter((item) => item.kind === 'local').map((item) => item.id),
    [orderedItems]
  )
  const visibleItems = React.useMemo(
    () => orderedItems.map((item) => ({ kind: item.kind, id: item.id })),
    [orderedItems]
  )
  useAutomationListFocusRecovery({
    rowKeys,
    containerRef: listRef,
    fallbackRef: toolbarRef
  })
  const handleSearchArrowNavigate = React.useCallback(
    (key: AutomationListArrowKey) => {
      const next = getAutomationListArrowNavigationTarget({
        items: visibleItems,
        selectedId: props.selectedRowKey,
        selectedExternalKey: props.selectedExternalKey,
        key
      })
      if (!next) {
        return
      }
      const alreadySelected =
        next.kind === 'local'
          ? props.selectedExternalKey === null && props.selectedRowKey === next.id
          : props.selectedExternalKey === next.id
      if (alreadySelected) {
        listRef.current
          ?.querySelector('[data-current="true"]')
          ?.scrollIntoView({ block: 'nearest' })
        return
      }
      pendingKeyboardScrollRef.current = true
      if (next.kind === 'local') {
        selectExternalKey(null)
        selectAutomationRow(next.id)
      } else {
        selectAutomationRow(null)
        selectExternalKey(next.id)
        setActivePaneTab('overview')
      }
    },
    [
      selectAutomationRow,
      selectExternalKey,
      props.selectedExternalKey,
      props.selectedRowKey,
      setActivePaneTab,
      visibleItems
    ]
  )
  const handleSearchEnter = createAutomationListEnterHandler({
    items: visibleItems,
    selectedId: props.selectedRowKey,
    selectedExternalKey: props.selectedExternalKey,
    selectAutomationRow,
    selectExternalKey,
    setActivePaneTab,
    onOpenDetail
  })
  React.useEffect(() => {
    if (!pendingKeyboardScrollRef.current) {
      return
    }
    pendingKeyboardScrollRef.current = false
    listRef.current?.querySelector('[data-current="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [props.selectedExternalKey, props.selectedRowKey])
  const listFilterActive = isAutomationListFilterActive(listFilter)
  // A leftover single-host query scope from before hosts moved into the Filters menu.
  const legacyScopeStableKey = automationHostFilterStableKey(hostCatalog.resolution.effective)
  const { entries: hostEntries, hostKeysWithRows } = hostCatalog
  const hostFilterMenu = React.useMemo(
    () =>
      automationHostFilterMenu({
        entries: hostEntries,
        hostKeysWithRows,
        selectedKeys: listFilter.hostStableKeys,
        legacyScopeKey: legacyScopeStableKey,
        t
      }),
    [hostEntries, hostKeysWithRows, listFilter.hostStableKeys, legacyScopeStableKey, t]
  )
  const emptyStateInput = {
    resolution: hostCatalog.resolution,
    ...searchCounts,
    filterActive: listFilterActive
  }
  const emptyState = resolveAutomationListEmptyState(emptyStateInput, t)
  const showTemplateWorkspace =
    !hasFilteredListItems && offersAutomationTemplates(emptyState, hasListItems)
  const selectLocalRow = React.useCallback(
    (rowKey: string) => {
      selectExternalKey(null)
      selectAutomationRow(rowKey)
      onOpenDetail()
    },
    [onOpenDetail, selectAutomationRow, selectExternalKey]
  )
  const selectExternalRow = React.useCallback(
    (entryKey: string) => {
      selectAutomationRow(null)
      selectExternalKey(entryKey)
      setActivePaneTab('overview')
      onOpenDetail()
    },
    [onOpenDetail, selectAutomationRow, selectExternalKey, setActivePaneTab]
  )
  const rowProps = {
    capturedOwners: hostCatalog.rows.capturedOwners,
    lastRunByAutomationId: EMPTY_AUTOMATION_RUNS,
    relativeNow: props.relativeNow,
    repoMap: props.repoMap,
    worktreeMap: props.worktreeMap,
    repoForRow: props.repoForRow,
    worktreeForRow: props.worktreeForRow,
    projectHostSetups: props.projectHostSetups,
    sshConnectionStates: props.sshConnectionStates,
    sshStateByEnvironment: props.sshStateByEnvironment,
    runtimeStatusByEnvironmentId: props.runtimeStatusByEnvironmentId,
    hostTargetFor: props.hostTargetFor,
    hostLabelById: props.hostLabelById,
    isActionEnabled: props.isActionEnabled,
    needsMigration: props.needsMigration,
    showHost,
    onSelect: selectLocalRow,
    onRunNow: props.runNow,
    onEdit: props.openEditDialog,
    onToggle: props.toggleAutomation,
    onDelete: props.requestDeleteAutomation,
    onReviewSetup: props.reviewSkippedSetup
  }

  return (
    <>
      <RailPageToolbar
        start={
          <>
            {tabs}
            {props.scopeControl}
          </>
        }
        fadeOverflow
        className={AUTOMATIONS_FLUSH_TABS_CLASS}
        endRef={toolbarRef}
        end={
          <AutomationListToolbar
            listSearchQuery={listSearchQuery}
            isListSearchQueryTooLarge={isListSearchQueryTooLarge}
            onListSearchQueryChange={onListSearchQueryChange}
            onSearchArrowNavigate={handleSearchArrowNavigate}
            onSearchEnter={handleSearchEnter}
            listFilter={listFilter}
            onListFilterChange={onListFilterChange}
            hostEntries={hostFilterMenu.hosts}
          />
        }
      />
      <div className={RAIL_PAGE_GUTTER_X}>
        {props.notice}
        {listFilterActive || legacyScopeStableKey !== null ? (
          <div className="flex flex-wrap items-center gap-1.5 py-2">
            <AutomationListFilterPills
              filter={listFilter}
              onChange={onListFilterChange}
              hostLabel={hostFilterMenu.selectedLabel}
              onClearHost={() => {
                onListFilterChange({ ...listFilter, hostStableKeys: [] })
                onSelectHost({ kind: 'all' })
              }}
            />
          </div>
        ) : null}
        <AutomationHostFilterNotice
          resolution={hostCatalog.resolution}
          onRecover={(action) => onRecoverHost(action)}
          className="mb-2"
        />
        <AutomationHostLoadSummary {...hostCatalog.loadCounts} />
        {uncheckedHostsLine(toolbarRef)}
      </div>
      <RailPageBody>
        <RailPageScroll
          ref={listRef}
          data-contextual-tour-target="automations-list"
          className="scrollbar-sleek min-h-0 flex-1 overflow-auto"
        >
          {showTemplateWorkspace ? (
            <div className="flex w-full flex-col gap-5 px-(--rail-page-gutter) pt-5 pb-8">
              {emptyState.kind === 'all-hosts-empty' ? null : (
                <AutomationListEmptyView
                  {...emptyStateInput}
                  className="py-4"
                  onRecover={(action) => onRecoverHost(action)}
                />
              )}
              <AutomationTemplateEmptyState onOpenCreate={openCreateDialog} />
              <div className="-mx-(--rail-page-gutter)">{props.programs}</div>
            </div>
          ) : (
            <div className="@container flex min-w-full flex-col pb-8">
              {hasFilteredListItems ? (
                <AutomationListSummaryBar groups={groups} onOpenCreate={openCreateDialog} />
              ) : null}
              <AutomationsListTableContent
                hasFilteredListItems={hasFilteredListItems}
                hasPrograms={Boolean(props.programs)}
                emptyStateKind={emptyState.kind}
                emptyStateInput={emptyStateInput}
                sentinelRef={sentinel}
                listSort={props.listSort}
                onListSortChange={props.onListSortChange}
                showHost={showHost}
                scrolledUnder={scrolledUnder}
                groups={groups}
                rowProps={rowProps}
                selectedExternalKey={props.selectedExternalKey}
                relativeNow={props.relativeNow}
                sshConnectionStates={props.sshConnectionStates}
                externalActionKey={props.externalActionKey}
                selectedRowKey={props.selectedRowKey}
                selectExternalRow={selectExternalRow}
                requestExternalAction={props.requestExternalAction}
                onRecoverHost={(action) => onRecoverHost(action)}
              />
              {props.programs}
            </div>
          )}
        </RailPageScroll>
      </RailPageBody>
    </>
  )
}
