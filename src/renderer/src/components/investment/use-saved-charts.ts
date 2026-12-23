import { useCallback, useMemo, useSyncExternalStore } from 'react'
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
}

type Snapshot = { directory?: Directory; failed?: boolean }
const subscriptions = new Map<string, ReturnType<typeof connect>>()

function directoryKey(scope: Context) {
  return JSON.stringify([workspaceKey(scope), scope.chartDirectory])
}

function listCharts(api: Pick<DesktopAssets, 'chart'>, workspace: string, expectedScope?: string) {
  return api.chart({
    selector: `id:${workspace}`,
    objectId: 'list',
    command: { action: 'list' },
    expectedScope
  })
}

// A CLI reveal needs main's workspace identity even when no chart list is mounted.
export async function matchesChartScope(
  api: Pick<DesktopAssets, 'chart'>,
  scope: Context,
  expectedScope: string
) {
  const entry = subscriptions.get(directoryKey(scope))
  const known = entry?.read().directory
  if (known) {
    return known.scopeKey === expectedScope
  }
  const directory = await (entry?.current() ?? listCharts(api, scope.workspace, expectedScope))
  return directory.scopeKey === expectedScope
}

function connect(api: DesktopAssets, workspace: string) {
  const listeners = new Set<() => void>()
  let snapshot: Snapshot = {}
  let pending: ReturnType<typeof listCharts> | undefined
  const latest = new Map<string, Pick<ChartNotice, 'cursor' | 'summary' | 'deleted'>>()
  const queued = new Map<string, ChartNotice>()
  function publish(next: Snapshot) {
    snapshot = next
    for (const listener of listeners) {
      listener()
    }
  }

  function update(notice: ChartNotice) {
    const directory = snapshot.directory
    if (!directory || notice.scopeKey !== directory.scopeKey) {
      return
    }
    const { objectRef, deleted, summary } = notice
    const last = latest.get(objectRef.id)
    if (last && (last.cursor > notice.cursor || (last.cursor === notice.cursor && last.deleted))) {
      return
    }
    if (deleted || summary) {
      const charts = directory.charts.slice()
      const index = charts.findIndex((chart) => chart.id === objectRef.id)
      if (
        index === -1 ||
        charts[index].cursor < notice.cursor ||
        (deleted && charts[index].cursor === notice.cursor)
      ) {
        latest.set(objectRef.id, { cursor: notice.cursor, summary, deleted })
        if (deleted && index !== -1) {
          charts.splice(index, 1)
        } else if (summary) {
          charts[index === -1 ? charts.length : index] = summary
        }
        publish({ directory: { ...directory, charts } })
      }
    }
  }
  async function load() {
    if (pending) {
      return
    }
    const previous = snapshot.directory
    publish({ directory: previous })
    try {
      pending = listCharts(api, workspace)
      const result = await pending
      if (previous?.scopeKey !== result.scopeKey) {
        latest.clear()
      }
      const charts = new Map((result.summaries ?? []).map((row) => [row.id, row]))
      for (const { id, cursor } of result.tombstones ?? []) {
        if ((latest.get(id)?.cursor ?? -1) <= cursor) {
          latest.set(id, { cursor, deleted: true })
        }
      }
      for (const [id, notice] of latest) {
        const row = charts.get(id)
        if (row && row.cursor > notice.cursor) {
          latest.delete(id)
        } else if (notice.deleted) {
          charts.delete(id)
        } else if (notice.summary && (!row || row.cursor < notice.cursor)) {
          charts.set(id, notice.summary)
        }
      }
      publish({
        directory: {
          scopeKey: result.scopeKey,
          charts: [...charts.values()]
        }
      })
    } catch {
      publish({ directory: previous, failed: !previous })
    } finally {
      pending = undefined
      if (snapshot.directory) {
        for (const notice of queued.values()) {
          update(notice)
        }
        queued.clear()
      }
    }
  }
  const stop = api.onChartChanged((notice) => {
    if (notice.workspace !== workspace || notice.templateVersion !== undefined) {
      return
    }
    if (!pending && snapshot.directory) {
      update(notice)
      return
    }
    if (!notice.summary && !notice.deleted) {
      return
    }
    const key = JSON.stringify([notice.scopeKey, notice.objectRef.id])
    const last = queued.get(key)
    if (!last || notice.cursor > last.cursor || (notice.deleted && notice.cursor === last.cursor)) {
      queued.set(key, { ...notice, tail: undefined })
    }
  })
  const retry = () => void load()
  retry()
  return {
    listeners,
    stop,
    read: () => snapshot,
    current: () => pending ?? snapshot.directory,
    retry
  }
}

export function useSavedCharts(scope: Context) {
  const api = scope.host === 'local' ? window.api?.assets : undefined
  const key = directoryKey(scope)
  const workspace = scope.workspace
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!api) {
        return () => {}
      }
      const entry = subscriptions.get(key) ?? connect(api, workspace)
      subscriptions.set(key, entry)
      entry.listeners.add(notify)
      return () => {
        entry.listeners.delete(notify)
        if (!entry.listeners.size) {
          subscriptions.delete(key)
          entry.stop()
        }
      }
    },
    [api, workspace, key]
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
