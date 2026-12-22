import type { ChartNotice } from '../../shared/chart'
import { sendToAllFullWindows } from '../window/app-window-routing'
const notices = new Map<string, { notice: ChartNotice; timer: NodeJS.Timeout }>()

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
  const from = Math.max(0, Math.min(old.from - tail.drop, tail.from))
  const prefix = old.bars.slice(
    Math.max(0, tail.drop - old.from),
    Math.max(0, tail.drop + tail.from - old.from)
  )
  pending.notice = {
    ...notice,
    tail: {
      ...tail,
      baseCursor: old.baseCursor,
      baseRevision: old.baseRevision,
      coalesced: true,
      drop: old.drop + tail.drop,
      first: tail.first ?? (tail.drop ? undefined : old.first),
      from,
      bars: prefix.concat(tail.bars),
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
