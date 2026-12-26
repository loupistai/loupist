import { bucket, type ChartResult, type ChartSignalLink } from '../../shared/chart'
import {
  aggregationTimezone,
  chartContributors,
  resolveChartSeries
} from '../../shared/chart-series-resolve'
import type { ChartCommand, Timeframe } from '../../shared/rpc-contract/chart-params'
import { signalBars, type SignalBars } from './chart-signal-rows'
import type { StoredChart } from './chart-drawings'
import { checkedScriptRows } from './chart-script-run'
import { key, requireThat } from './contract'

type SignalView = Pick<StoredChart, 'source' | 'synthetic' | 'resolution'> & {
  bars: SignalBars
  priorSource: string
  stitchedFrom?: Timeframe
}

export type SignalSnapshot = Pick<
  StoredChart,
  'cursor' | 'symbol' | 'mode' | 'sample' | 'tf' | 'signalLinks' | 'studies' | 'sessionTimezone'
> & {
  id: string
  streaming: boolean
  priorSymbol: StoredChart['symbol']
  incoming: Timeframe
  recoveredThrough?: number
  link?: Pick<Extract<ChartCommand, { action: 'study-update' }>, 'id' | 'signal'>
  views: Map<Timeframe, SignalView>
}
export type SignalResult = {
  cursor: number
  links?: ChartSignalLink[]
  signals: ChartResult['signals']
}
export type SignalRequest = {
  signalWork?: 'prepare' | { commit: SignalResult }
}
export type SignalReply = ChartResult & { snapshot?: SignalSnapshot }

export function needsSnapshot(previous: StoredChart, next: StoredChart, c: ChartCommand) {
  if (c.action === 'study-update') {
    return !!c.signal
  }
  if (!next.signalLinks?.length || c.action !== 'stream') {
    return c.action === 'load' && !!next.signalLinks?.length
  }
  if (previous.bars.at(-1)?.timestamp === next.bars.at(-1)?.timestamp) {
    return false
  }
  const closed = next.bars.at(-2)?.timestamp
  return (
    c.recovery ||
    next.feed?.recovering ||
    previous.resolution !== next.resolution ||
    previous.source !== next.source ||
    previous.symbol !== next.symbol ||
    closed === undefined ||
    next.signalLinks.some((link) => link.tf !== next.resolution || link.through < closed)
  )
}

export function prepareSignalSnapshot(
  previous: StoredChart,
  next: StoredChart,
  c: ChartCommand
): SignalSnapshot {
  const link = c.action === 'study-update' ? { id: c.id, signal: c.signal } : undefined
  const { tf, mode, sample, signalLinks, symbol, sessionTimezone } = next
  const linkTf = link?.signal?.tf ?? tf
  const views = new Map<Timeframe, SignalView>()
  for (const frame of link ? [linkTf] : (signalLinks?.map((item) => item.tf) ?? [])) {
    if (!views.has(frame)) {
      const { bars, source, synthetic, resolution, stitchedFrom } = resolveChartSeries(next, frame)
      views.set(frame, {
        priorSource: chartContributors(previous, frame).selected.source,
        bars: signalBars(bars),
        source,
        synthetic,
        resolution,
        stitchedFrom
      })
    }
  }
  return {
    cursor: previous.cursor,
    id: next.objectRef.id,
    tf,
    mode,
    sample,
    symbol,
    priorSymbol: previous.symbol,
    sessionTimezone,
    signalLinks,
    views,
    link,
    streaming: c.action === 'stream',
    incoming: c.action === 'load' ? c.tf : next.resolution,
    recoveredThrough: next.feed?.recoveredThrough,
    studies: next.studies.filter((study) =>
      link ? study.id === link.id : signalLinks?.some((item) => item.studyId === study.id)
    )
  }
}

export function computeSignals(scope: string, snapshot: SignalSnapshot): SignalResult {
  const signals = evaluateSignals(scope, snapshot)
  return { cursor: snapshot.cursor, links: snapshot.signalLinks, signals }
}

// Persist the watermark with the bars, before offering a wake to the desktop.
export function advanceChartSignals(
  scope: string,
  previous: StoredChart,
  next: StoredChart,
  command: ChartCommand
): ChartResult['signals'] {
  if (next === previous) {
    return
  }
  if (command.action === 'study-update' && command.signal !== undefined) {
    next.signalLinks = computeSignals(scope, prepareSignalSnapshot(previous, next, command)).links
    return
  }
  if (!next.signalLinks?.length) {
    return
  }
  if (next.studies !== previous.studies) {
    next.signalLinks = next.signalLinks.filter((link) =>
      next.studies.some(
        (s) =>
          s.id === link.studyId &&
          s.origin.kind === 'script' &&
          s.origin.versionHash === link.versionHash
      )
    )
  }
  const streaming = command.action === 'stream'
  if (next.sample || (!streaming && command.action !== 'load')) {
    return
  }
  if (streaming && previous.bars.at(-1)?.timestamp === next.bars.at(-1)?.timestamp) {
    return
  }
  const computed = computeSignals(scope, prepareSignalSnapshot(previous, next, command))
  next.signalLinks = computed.links
  return computed.signals
}

function evaluateSignals(scope: string, next: SignalSnapshot): ChartResult['signals'] {
  function signalView(tf: Timeframe) {
    const display = next.views.get(tf)
    requireThat(display, 'Invalid study signal')
    return display
  }
  if (next.link) {
    const { id, signal } = next.link
    const links = next.signalLinks?.filter((link) => link.studyId !== id) ?? []
    if (signal) {
      const linkTf = signal.tf ?? next.tf
      const study = next.studies.find((s) => s.id === id)
      const { bars, synthetic } = signalView(linkTf)
      const through = bars.times.at(-1)
      requireThat(
        !next.sample &&
          !synthetic &&
          through !== undefined &&
          study?.origin.kind === 'script' &&
          study.origin.manifest.plots.some((p) => p.kind === 'signal' && p.key === signal.key),
        'Invalid study signal'
      )
      const rows = checkedScriptRows(study, { scope, id: next.id, tf: linkTf, bars })
      links.push({
        key: signal.key,
        automationId: signal.automationId,
        generation: next.cursor + 1,
        studyId: id,
        versionHash: study.origin.versionHash,
        tf: linkTf,
        active: !!rows.at(-1)?.[signal.key],
        through
      })
    }
    next.signalLinks = links.length ? links : undefined
    return
  }
  if (!next.signalLinks?.length || next.sample) {
    return
  }
  const { streaming, incoming } = next
  const groups = new Map<string, ChartSignalLink[]>()
  next.signalLinks = next.signalLinks.map((link): ChartSignalLink => {
    const display = signalView(link.tf)
    if (
      display.source !== display.priorSource ||
      next.symbol !== next.priorSymbol ||
      display.synthetic
    ) {
      return { ...link, blocked: true }
    }
    if (link.blocked || (display.resolution !== incoming && display.stitchedFrom !== incoming)) {
      return link
    }
    const { bars } = display
    const { times } = bars
    if (!streaming && next.mode === 'live') {
      link = { ...link, restoredThrough: times.at(-1) }
    }
    const end = times.length - (streaming || next.mode === 'live' ? 2 : 1)
    const through = times[end]
    if (through === undefined || through <= link.through) {
      return link
    }
    const study = next.studies.find((s) => s.id === link.studyId)
    const advanced: ChartSignalLink = { ...link, through }
    if (study?.origin.kind === 'script' && study.origin.versionHash === link.versionHash) {
      try {
        const rows = checkedScriptRows(study, { scope, id: next.id, tf: link.tf, bars })
        const restored = streaming ? next.recoveredThrough : undefined
        const lastRecovered = Math.max(
          link.restoredThrough ?? -1,
          restored === undefined
            ? -1
            : bucket(restored, link.tf, aggregationTimezone(incoming, next.sessionTimezone))
        )
        let from = end
        while (from > 0 && times[from - 1] > link.through) {
          from--
        }
        let prior = from > 0 ? !!rows[from - 1][link.key] : link.active
        for (let index = from; index <= end; index++) {
          const at = times[index]
          const active = !!rows[index][link.key]
          const previousAt = times[index - 1] ?? link.through
          const lateClose = streaming && bucket(times[index + 1] - 1, link.tf) !== at
          if (lateClose) {
            advanced.unresolvedThrough = at
          }
          if (bucket(at - 1, link.tf) !== previousAt && streaming) {
            advanced.unresolvedThrough = at
          } else if (active && !prior) {
            if (
              lateClose ||
              index !== end ||
              (streaming ? at <= lastRecovered || from !== end : next.mode !== 'batch')
            ) {
              advanced.missed = (advanced.missed ?? 0) + 1
              advanced.lastMissed = at
            } else {
              const group = groups.get(link.automationId) ?? []
              group.push(advanced)
              groups.set(link.automationId, group)
            }
          }
          prior = active
        }
        advanced.active = prior
        return advanced
      } catch {
        // Don't replay an indeterminate edge on a later correction.
      }
    }
    return { ...link, through, unresolvedThrough: through }
  })

  if (!groups.size) {
    return
  }
  return Array.from(groups, ([automationId, links]) => {
    const members = links
      .map(({ generation, studyId, versionHash, key, tf, through }) =>
        JSON.stringify([generation, studyId, versionHash, key, tf, through, signalView(tf).source])
      )
      .sort()
    const signalId = key('chart-signal', scope, next.id, next.symbol, automationId, members)
    for (const link of links) {
      if (link.lastWake) {
        link.earlierWakes = [link.lastWake, ...(link.earlierWakes ?? [])].slice(0, 7)
      }
      link.lastWake = { signalId, at: link.through }
    }
    return { automationId, signalId }
  })
}
