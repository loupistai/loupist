import { Suspense, useLayoutEffect } from 'react'
import { create } from 'zustand'
import { lazyWithRetry } from '@/app-shell/startup/lazy-with-retry'
import { useAppStoreEntry } from '@/store/use-app-store-keys'
import { PaneCard } from '../tab-group/panel/PaneCard'

const InvestmentPane = lazyWithRetry(() => import('./InvestmentPane'))

const useRecentInvestments = create<readonly string[]>(() => [])

export function InvestmentPaneSlots({
  worktreeId,
  groupId,
  active,
  isFocused
}: {
  worktreeId: string
  groupId: string
  active: string | null
  isFocused: boolean
}) {
  const recent = useRecentInvestments()
  const tabs = useAppStoreEntry('unifiedTabsByWorktree', worktreeId)
  useLayoutEffect(() => {
    if (active) {
      useRecentInvestments.setState(
        (previous) => [active, ...previous.filter((id) => id !== active)].slice(0, 4),
        true
      )
    }
  }, [active])
  return tabs
    ?.filter(
      (tab) =>
        tab.contentType === 'investment' &&
        tab.groupId === groupId &&
        (tab.id === active || recent.includes(tab.id))
    )
    .map((tab) => {
      const visible = tab.id === active
      return (
        <PaneCard
          key={tab.id}
          className="absolute inset-0"
          surfaceClassName="bg-background"
          style={visible ? undefined : { display: 'none' }}
          inert={!visible}
          active={visible && isFocused}
        >
          <Suspense fallback={null}>
            <InvestmentPane
              tabId={tab.id}
              workspaceId={worktreeId}
              entityId={tab.entityId}
              visible={visible}
              isFocused={visible && isFocused}
            />
          </Suspense>
        </PaneCard>
      )
    })
}
