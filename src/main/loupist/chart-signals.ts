import { bucket, type ChartResult, type ChartSignalLink } from '../../shared/chart'
import type { ChartCommand } from '../../shared/rpc-contract/chart-params'
import { view } from './chart-commands'
import type { StoredChart } from './chart-drawings'
import { checkedScriptRows } from './chart-script-run'
import { key, requireThat } from './contract'

export type SignalSnapshot = { previous: StoredChart; next: StoredChart; command: ChartCommand }
export type SignalResult = {
  cursor: number
  links?: ChartSignalLink[]
  signals: ChartResult['signals']
}
export type SignalRequest = {
  signalWork?: 'prepare' | { compute: SignalSnapshot } | { commit: SignalResult }
}
export type SignalReply = ChartResult & { snapshot?: SignalSnapshot; computed?: SignalResult }

export function computeSignals(
  scope: string,
  { previous, next, command }: SignalSnapshot
): SignalResult {
  const signals = advanceChartSignals(scope, previous, next, command)
  return { cursor: previous.cursor, links: next.signalLinks, signals }
}

export function needsSnapshot(previous: StoredChart, next: StoredChart, c: ChartCommand) {
  return (
    (c.action === 'study-update' && !!c.signal) ||
    (next.signalLinks?.length &&
      (c.action === 'load' ||
        (c.action === 'stream' && previous.bars.at(-1)?.timestamp !== next.bars.at(-1)?.timestamp)))
  )
}

function linkSignal(next: StoredChart, command: Extract<ChartCommand, { action: 'study-update' }>) {
  const { id, signal } = command
  const links = next.signalLinks?.filter((link) => link.studyId !== id) ?? []
  if (signal) {
    const study = next.studies.find((s) => s.id === id)
    const { bars, synthetic } = view(next, next.tf)
    const through = bars.at(-1)?.timestamp
    requireThat(
      !next.sample &&
        !synthetic &&
        through !== undefined &&
        study?.origin.kind === 'script' &&
        study.origin.manifest.plots.some((p) => p.kind === 'signal' && p.key === signal.key),
      'Invalid study signal'
    )
    links.push({
      ...signal,
      generation: next.cursor + 1,
      studyId: id,
      versionHash: study.origin.versionHash,
      tf: next.tf,
      active: !!checkedScriptRows(study, bars).at(-1)?.[signal.key],
      through
    })
  }
  next.signalLinks = links.length ? links : undefined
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
    linkSignal(next, command)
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
  const incoming = command.action === 'load' ? command.tf : next.resolution
  const groups = new Map<string, ChartSignalLink[]>()
  next.signalLinks = next.signalLinks.map((link): ChartSignalLink => {
    const display = view(next, link.tf)
    const original = view(previous, link.tf)
    if (
      display.source !== original.source ||
      display.symbol !== original.symbol ||
      display.synthetic
    ) {
      return { ...link, blocked: true }
    }
    if (link.blocked || display.resolution !== incoming) {
      return link
    }
    const { bars } = display
    if (!streaming && next.mode === 'live') {
      link = { ...link, restoredThrough: bars.at(-1)?.timestamp }
    }
    const end = bars.length - (streaming || next.mode === 'live' ? 2 : 1)
    const through = bars[end]?.timestamp
    if (through === undefined || through <= link.through) {
      return link
    }
    const study = next.studies.find((s) => s.id === link.studyId)
    const advanced: ChartSignalLink = { ...link, through }
    if (study?.origin.kind === 'script' && study.origin.versionHash === link.versionHash) {
      try {
        const rows = checkedScriptRows(study, bars)
        const restored = streaming ? next.feed?.recoveredThrough : undefined
        const lastRecovered = Math.max(
          link.restoredThrough ?? -1,
          restored === undefined ? -1 : bucket(restored, link.tf)
        )
        let from = end
        while (from > 0 && bars[from - 1].timestamp > link.through) {
          from--
        }
        let prior = from > 0 ? !!rows[from - 1][link.key] : link.active
        for (let index = from; index <= end; index++) {
          const at = bars[index].timestamp
          const active = !!rows[index][link.key]
          const previousAt = bars[index - 1]?.timestamp ?? link.through
          const lateClose = streaming && bucket(bars[index + 1].timestamp - 1, link.tf) !== at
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
        JSON.stringify([generation, studyId, versionHash, key, tf, through, view(next, tf).source])
      )
      .sort()
    const signalId = key(
      'chart-signal',
      scope,
      next.objectRef.id,
      next.symbol,
      automationId,
      members
    )
    for (const link of links) {
      if (link.lastWake) {
        link.earlierWakes = [link.lastWake, ...(link.earlierWakes ?? [])].slice(0, 7)
      }
      link.lastWake = { signalId, at: link.through }
    }
    return { automationId, signalId }
  })
}
