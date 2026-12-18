import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useLatestHandler } from '@/lib/use-latest-handler'
import { useIntlLocale } from '@/i18n/use-translate'
import type { ChartNotice, ChartSummary } from '../../../../shared/chart'
import type { DesktopAssets } from '../../../../shared/desktop-assets'
import type { Context } from './investment-context'
import { workspaceKey } from './investment-state'
import { useProjectWatch } from './use-project-watch'
import { resolveWatchDisplay, watchListingLabel } from './watch-display'

type Directory = {
  scopeKey: string
  charts: ChartSummary[]
  recover?: () => void
}

type Listener = { notify: () => void; reveal: (notice: ChartNotice) => void }
type Snapshot = { directory?: Directory; failed?: boolean }
const subscriptions = new Map<string, ReturnType<typeof connect>>()

function connect(api: DesktopAssets, workspace: string) {
  const listeners = new Set<Listener>()
  let snapshot: Snapshot = {}
  let pending = false
  const queued = new Map<string, ChartNotice>()
  function publish(next: Snapshot) {
    snapshot = next
    for (const listener of listeners) {
      listener.notify()
    }
  }

  function update(notice: ChartNotice) {
    const directory = snapshot.directory
    if (!directory || notice.scopeKey !== directory.scopeKey) {
      return
    }
    const { objectRef, deleted, summary } = notice
    if (deleted || summary) {
      const charts = directory.charts.slice()
      const index = charts.findIndex((chart) => chart.id === objectRef.id)
      if (index === -1 || charts[index].cursor < notice.cursor) {
        if (deleted && index !== -1) {
          charts.splice(index, 1)
        } else if (summary) {
          charts[index === -1 ? charts.length : index] = summary
        }
        publish({ directory: { ...directory, charts } })
      }
    }
    if (notice.reveal) {
      for (const listener of listeners) {
        listener.reveal(notice)
      }
    }
  }
  async function load(recoverLegacy?: true) {
    if (pending) {
      return
    }
    pending = true
    const previous = snapshot.directory
    publish({ directory: previous && { ...previous, recover: undefined } })
    try {
      const result = await api.chart({
        selector: `id:${workspace}`,
        objectId: 'list',
        command: { action: 'list', recoverLegacy }
      })
      publish({
        directory: {
          scopeKey: result.scopeKey,
          charts: result.summaries ?? [],
          recover: result.legacyAvailable ? () => void load(true) : undefined
        }
      })
    } catch {
      publish({ directory: previous, failed: !previous })
    } finally {
      pending = false
      for (const notice of queued.values()) {
        update(notice)
      }
      queued.clear()
    }
  }
  const stop = api.onChartChanged((notice) => {
    if (notice.workspace !== workspace || notice.templateVersion !== undefined) {
      return
    }
    if (!pending) {
      update(notice)
      return
    }
    const id =
      notice.reveal?.reply?.requestId ?? JSON.stringify([notice.scopeKey, notice.objectRef.id])
    const reveal = notice.reveal ?? queued.get(id)?.reveal
    queued.set(id, notice.deleted ? notice : { ...notice, reveal })
  })
  const retry = () => void load()
  retry()
  return { listeners, stop, read: () => snapshot, retry }
}

export function useSavedCharts(scope: Context, onReveal?: (notice: ChartNotice) => void) {
  const api = scope.host === 'local' ? window.api?.assets : undefined
  const key = JSON.stringify([workspaceKey(scope), scope.chartDirectory])
  const workspace = scope.workspace
  const reveal = useLatestHandler((notice: ChartNotice) => onReveal?.(notice))
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!api) {
        return () => {}
      }
      const entry = subscriptions.get(key) ?? connect(api, workspace)
      subscriptions.set(key, entry)
      const listener = { notify, reveal }
      entry.listeners.add(listener)
      return () => {
        entry.listeners.delete(listener)
        if (!entry.listeners.size) {
          subscriptions.delete(key)
          entry.stop()
        }
      }
    },
    [api, workspace, key, reveal]
  )
  const snapshot = useSyncExternalStore(subscribe, () => subscriptions.get(key)?.read())
  const watch = useProjectWatch(scope)
  const locale = useIntlLocale()
  const names = useMemo(() => {
    const labels = new Map<string, string>()
    if (watch && typeof watch === 'object') {
      for (const entry of watch.entries) {
        const display = resolveWatchDisplay(entry.asset, locale, entry.id)
        labels.set(display.chartSymbol, watchListingLabel(display))
      }
    }
    return labels
  }, [watch, locale])
  const directory = useMemo(() => {
    const saved = snapshot?.directory
    if (!saved || !names.size) {
      return saved
    }
    return {
      ...saved,
      charts: saved.charts.map((chart) => {
        const label = chart.name === chart.id && names.get(chart.id)
        return label ? { ...chart, name: label } : chart
      })
    }
  }, [names, snapshot])
  return {
    directory,
    failed: snapshot?.failed,
    retry: () => subscriptions.get(key)?.retry(),
    watch
  }
}
