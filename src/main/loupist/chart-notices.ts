import type { ChartBarPatch, ChartNotice, ChartTail } from '../../shared/chart'
import { intervals, type Timeframe } from '../../shared/rpc-contract/chart-params'
import { sendToAllFullWindows } from '../window/app-window-routing'
const notices = new Map<string, { notice: ChartNotice; timer: NodeJS.Timeout }>()

function combine(old: ChartBarPatch, tail: ChartBarPatch): ChartBarPatch {
  const from = Math.max(0, Math.min(old.from - tail.drop, tail.from))
  const prefix = old.bars.slice(
    Math.max(0, tail.drop - old.from),
    Math.max(0, tail.drop + tail.from - old.from)
  )
  return {
    coverage: tail.coverage,
    drop: old.drop + tail.drop,
    first: tail.first ?? (tail.drop ? undefined : old.first),
    from,
    bars: prefix.concat(tail.bars)
  }
}

function mergeSiblings(old: ChartTail, tail: ChartTail): ChartTail['siblings'] {
  if (tail.revision === tail.baseRevision) {
    return old.siblings
  }
  if (old.revision === old.baseRevision) {
    return tail.siblings
  }
  if (!old.siblings || !tail.siblings) {
    return undefined
  }
  const merged: Partial<Record<Timeframe, ChartBarPatch>> = {}
  for (const tf of intervals) {
    const oldBars = old.siblings[tf]
    const tailBars = tail.siblings[tf]
    if (!oldBars || !tailBars) {
      continue
    }
    merged[tf] = combine(oldBars, tailBars)
  }
  return Object.keys(merged).length ? merged : undefined
}

export function publishChart(notice: ChartNotice) {
  const key = JSON.stringify([notice.workspace, notice.scopeKey, notice.objectRef.id])
  const pending = notices.get(key)
  const tail = notice.tail
  if (!tail) {
    if (pending) {
      clearTimeout(pending.timer)
      notices.delete(key)
      if (!notice.deleted) {
        sendToAllFullWindows('assets:chartChanged', pending.notice)
      }
    }
    sendToAllFullWindows('assets:chartChanged', notice)
    return
  }
  if (!pending) {
    const timer = setTimeout(() => {
      const last = notices.get(key)
      notices.delete(key)
      if (last) {
        sendToAllFullWindows('assets:chartChanged', last.notice)
      }
    }, 60)
    notices.set(key, { notice, timer })
    return
  }
  if (notice.cursor <= pending.notice.cursor) {
    return
  }
  const old = pending.notice.tail
  if (
    !old ||
    tail.baseCursor !== pending.notice.cursor ||
    tail.baseRevision !== old.revision ||
    tail.tf !== old.tf
  ) {
    pending.notice = { ...notice, tail: undefined }
    return
  }
  pending.notice = {
    ...notice,
    tail: {
      ...tail,
      baseCursor: old.baseCursor,
      baseRevision: old.baseRevision,
      coalesced: true,
      ...combine(old, tail),
      siblings: mergeSiblings(old, tail),
      signalLinks: tail.signalLinks ?? old.signalLinks
    }
  }
}

export function clearChartNotices() {
  for (const item of notices.values()) {
    clearTimeout(item.timer)
  }
  notices.clear()
}
