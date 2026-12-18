import type { ChartSignalLink } from '../../shared/chart'
import type { ChartCommand } from '../../shared/rpc-contract/chart-params'
import { view } from './chart-commands'
import type { StoredChart } from './chart-drawings'
import type { Actor } from './chart-layout'
import { checkedScriptRows } from './chart-script-run'
import { requireThat } from './contract'

function linkSignal(
  next: StoredChart,
  command: Extract<ChartCommand, { action: 'study-update' }>,
  author: Actor
) {
  const { id, signal } = command
  requireThat(author === 'user', 'denied')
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
  previous: StoredChart,
  next: StoredChart,
  command: ChartCommand,
  author: Actor
): string[] | undefined {
  if (next === previous) {
    return
  }
  if (command.action === 'study-update' && command.signal !== undefined) {
    linkSignal(next, command, author)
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
  if (
    next.sample ||
    (streaming
      ? view(previous, next.resolution).bars.at(-1)?.timestamp === next.bars.at(-1)?.timestamp
      : command.action !== 'load' || next.mode !== 'batch')
  ) {
    return
  }
  const incoming = command.action === 'load' ? command.tf : next.resolution
  const wake = new Set<string>()
  next.signalLinks = next.signalLinks.map((link): ChartSignalLink => {
    const display = view(next, link.tf)
    if (display.synthetic || display.resolution !== incoming) {
      return link
    }
    const index = display.bars.length - (streaming ? 2 : 1)
    const through = display.bars[index]?.timestamp
    if (through === undefined || through <= link.through) {
      return link
    }
    const study = next.studies.find((s) => s.id === link.studyId)
    if (study?.origin.kind === 'script' && study.origin.versionHash === link.versionHash) {
      try {
        const rows = checkedScriptRows(study, display.bars)
        const active = !!rows[index][link.key]
        const prior = index > 0 ? !!rows[index - 1][link.key] : link.active
        if (active && !prior) {
          wake.add(link.automationId)
        }
        return { ...link, through, active }
      } catch {
        // A study error must not reject market data or replay on the next correction.
      }
    }
    return { ...link, through }
  })
  return wake.size ? [...wake] : undefined
}
