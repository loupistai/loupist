import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { requireThat } from '../contract'
import { comparisonPeers } from '../../../shared/loupist/lens-wiki'
import { comparisonInput, type LensRequest } from '../../../shared/loupist/lens-request'
import type { LensPage } from '../../../shared/loupist/lens-page'
import { isDeepStrictEqual as same } from 'node:util'
import type {
  EntityRef,
  PortableDimension,
  LensCheck,
  WorldBindingPort
} from '../../../shared/loupist/lens-wiki'
import { compareDecimals } from '../../../shared/loupist/decimal-check'
import { matches, end, read } from './checks'

function comparisonDimensions(
  peers: EntityRef[],
  checks: LensCheck[],
  world: WorldBindingPort,
  mode: 'exact' | 'latest' = 'exact'
) {
  const rows = new Map<string, PortableDimension>()
  function add(d: PortableDimension, period?: string) {
    const exact = d.periodSelector.mode === 'exact' ? d.periodSelector.period : period
    if (mode === 'exact' && !exact) {
      return
    }
    const key = JSON.stringify([
      d.metric,
      d.unit,
      d.currency,
      d.basis,
      d.measurementScope,
      d.shareClass,
      mode === 'exact' ? exact : null
    ])
    rows.set(key, {
      ...d,
      periodSelector: mode === 'exact' && exact ? { mode, period: exact } : { mode: 'latest' }
    })
  }
  for (const { target, lastSnapshot } of checks) {
    if (target.kind === 'metric') {
      add(target.dimension, lastSnapshot?.period)
    } else {
      add(target.left.dimension, lastSnapshot?.period)
      add(target.right.dimension, lastSnapshot?.rightPeriod)
    }
  }
  for (const peer of peers) {
    const binding = world.resolveEntity(peer)
    if (binding.status === 'bound') {
      for (const row of world.getObservations(binding.localWorldId)) {
        add(row.dimension, row.period)
      }
    }
  }
  return [...rows.values()]
}

export function comparePeers(
  peers: EntityRef[],
  dimensions: PortableDimension[],
  checks: LensCheck[],
  world: WorldBindingPort,
  mode: 'latest' | 'exact' = 'exact',
  now = Date.now(),
  includeWitnesses = false
) {
  return dimensions.map((dimension) => {
    if (mode === 'exact' && dimension.periodSelector.mode !== 'exact') {
      throw new LoupistDomainError('exact_period_required')
    }
    const selected: PortableDimension =
      mode === 'latest' ? { ...dimension, periodSelector: { mode: 'latest' } } : dimension
    const cells = peers.map((entity) => {
      const live = read(world, { entity, dimension: selected }, now, includeWitnesses)
      if (live === 'ambiguous') {
        return { entity, source: 'ambiguous' }
      }
      if (live) {
        return {
          entity,
          source: 'live',
          period: live.period,
          values: live.values,
          observedAt: live.observedAt,
          contested: live.contested,
          imported: live.imported,
          ...(live.witnesses && { witnesses: live.witnesses })
        }
      }
      const snapshots = checks.flatMap(({ target, lastSnapshot: s }) =>
        target.kind === 'metric' &&
        s &&
        same(target.entity, entity) &&
        matches(target.dimension, selected) &&
        (selected.periodSelector.mode === 'exact'
          ? s.period === selected.periodSelector.period
          : end(s.period) <= now)
          ? [s]
          : []
      )
      const cut = Math.max(...snapshots.map((s) => end(s.period)))
      const rows =
        selected.periodSelector.mode === 'exact'
          ? snapshots
          : snapshots.filter((s) => end(s.period) === cut)
      if (!rows.length) {
        return { entity, source: 'unbound' }
      }
      if (rows.some((r) => r.period !== rows[0].period)) {
        return { entity, source: 'ambiguous' }
      }
      const values = [...new Set(rows.flatMap((s) => s.values))]
      return {
        entity,
        source: 'offline',
        period: rows[0].period,
        observedAt: rows.reduce((a, b) =>
          Date.parse(a.observedAt) < Date.parse(b.observedAt) ? a : b
        ).observedAt,
        values,
        contested:
          rows.some((s) => s.state === 'contested') ||
          values.some((v) => compareDecimals(v, values[0]) !== 0n)
      }
    })
    return {
      dimension: selected,
      cells,
      mixedPeriods: new Set(cells.map((c) => c.period).filter(Boolean)).size > 1
    }
  })
}

export function handleComparison(
  request: LensRequest,
  desktop: boolean,
  head: LensPage | undefined,
  selectedChecks: LensCheck[],
  world: WorldBindingPort
) {
  const { input } = request
  if (request.id || input?.discover === true) {
    requireThat(head, 'page_not_found')
  }
  const args = comparisonInput.parse(input ?? {})
  const peers = args.peers ?? (head ? [...comparisonPeers(head, selectedChecks).values()] : [])
  requireThat(peers.length <= 128, 'invalid_lens_request')
  if (args.discover) {
    if (!peers.length) {
      return { total: 0, rows: [], hint: 'no_peers_configured' }
    }
    const dimensions = comparisonDimensions(peers, selectedChecks, world, request.mode)
    const start = args.start ?? 0
    return {
      total: dimensions.length,
      ...(!dimensions.length && { hint: 'no_comparable_dimensions' }),
      rows: comparePeers(
        peers,
        dimensions.slice(start, start + 32),
        selectedChecks,
        world,
        request.mode,
        Date.now(),
        desktop
      )
    }
  }
  const dimensions =
    args.dimensions ??
    selectedChecks.flatMap((c) => (c.target.kind === 'metric' ? [c.target.dimension] : []))
  requireThat(dimensions.length <= 128, 'invalid_lens_request')
  if (!peers.length || !dimensions.length) {
    return []
  }
  return comparePeers(peers, dimensions, selectedChecks, world, request.mode)
}
