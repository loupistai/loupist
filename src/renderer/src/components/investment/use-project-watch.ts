import { useCallback, useSyncExternalStore } from 'react'
import { getIntlLocale } from '@/i18n/i18n'
import { watchChartId } from '../../../../shared/watch-listing'
import { resolveWatchDisplay, watchListingLabel } from './watch-display'
import { workspaceKey, type InvestmentScope } from './investment-state'
import { openWatchSession, type WatchState } from './watch-session'

// Main allows one assets lease per renderer. The tree, strip and editor share it.
type Subscription = {
  state: WatchState
  listeners: Set<() => void>
  close: () => void
}
const subscriptions = new Map<string, Subscription>()

export function currentListingLabel(scope: InvestmentScope, id: string) {
  const state = subscriptions.get(workspaceKey(scope))?.state
  if (!state || typeof state !== 'object') {
    return undefined
  }
  const row = state.entries.find((entry) => watchChartId(entry) === id)
  if (!row) {
    return undefined
  }
  const display = resolveWatchDisplay(row.asset, getIntlLocale(), row.id)
  return watchListingLabel(display)
}

export function useProjectWatch(scope: InvestmentScope) {
  return useProjectWatchSelection(scope, true, (state) => state)
}

export function useProjectWatchSelection<T>(
  scope: InvestmentScope,
  enabled: boolean,
  select: (state: WatchState | null) => T
) {
  const host = scope.host
  const api =
    enabled && (host === 'local' || (scope.kind === 'project' && host.startsWith('ssh:')))
      ? window.api?.assets
      : undefined
  const key = workspaceKey(scope)
  const workspace = scope.workspace
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!api) {
        return () => {}
      }
      let subscription = subscriptions.get(key)
      if (!subscription) {
        const entry: Subscription = { state: 'opening', listeners: new Set(), close: () => {} }
        entry.close = openWatchSession(
          api,
          { workspace, host },
          () => true,
          () => () => {},
          (state) => {
            entry.state = state
            entry.listeners.forEach((listener) => listener())
          }
        )
        subscriptions.set(key, entry)
        subscription = entry
      }
      subscription.listeners.add(notify)
      return () => {
        subscription.listeners.delete(notify)
        if (!subscription.listeners.size) {
          subscriptions.delete(key)
          subscription.close()
        }
      }
    },
    [api, key, workspace, host]
  )
  return useSyncExternalStore(subscribe, () =>
    select(api ? (subscriptions.get(key)?.state ?? 'opening') : null)
  )
}
