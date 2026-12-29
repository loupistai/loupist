import type { WorldHit } from '../../../../../shared/loupist/world-query'
import { formatObservationPeriod } from './world-authority'

export type ContestedWitnessGroup = {
  key: string
  metricLabel: string
  periodLabel: string
  basisLabel: string
  scopeLabel: string
  witnesses: WorldHit[]
}

/** Deterministic witness order preserving all conflicting sides without dropping weaker claims. */
export function sortWitnesses(a: WorldHit, b: WorldHit): number {
  return (
    b.authorityRank - a.authorityRank ||
    b.recordedAt.localeCompare(a.recordedAt) ||
    a.revisionId.localeCompare(b.revisionId)
  )
}

function evidenceKey(hit: WorldHit): string {
  const { citation, observation } = hit
  if (observation) {
    const m = observation.measurement
    return JSON.stringify([
      'series',
      hit.fromId,
      m.assetId,
      m.metric,
      m.unit,
      m.denomination,
      m.basis,
      m.measurementScope,
      citation.cell?.instrument,
      citation.cell?.shareClass
    ])
  }
  if (citation.cell) {
    return hit.revisionId
  }
  return JSON.stringify([
    'quote',
    hit.title,
    hit.url,
    citation.selectedDigest,
    citation.byteStart,
    citation.byteEnd,
    hit.authorityRank,
    [...hit.originTaintJson].sort()
  ])
}

export function groupEvidence(hits: readonly WorldHit[]) {
  const groups = new Map<string, WorldHit[]>()
  for (const hit of hits) {
    const key = evidenceKey(hit)
    const group = groups.get(key)
    if (group) {
      group.push(hit)
    } else {
      groups.set(key, [hit])
    }
  }
  return Array.from(groups, ([key, witnesses]) => {
    if (witnesses[0].observation) {
      witnesses.sort((a, b) => {
        const left = a.observation!.measurement
        const right = b.observation!.measurement
        return right.endUs - left.endUs || right.startUs - left.startUs || sortWitnesses(a, b)
      })
    }
    return { key, witnesses }
  })
}

/** Groups contested observation hits by metric identity while preserving qualitative claims. */
export function buildContestedGroups(hits: readonly WorldHit[]): {
  contestedGroups: ContestedWitnessGroup[]
  contestedStatements: WorldHit[]
} {
  const grouped = new Map<string, ContestedWitnessGroup>()
  const contestedStatements: WorldHit[] = []
  for (const hit of hits) {
    if (!hit.contested) {
      continue
    }
    const obs = hit.observation
    if (!obs) {
      contestedStatements.push(hit)
      continue
    }
    const m = obs.measurement
    const key = JSON.stringify([
      hit.fromId,
      m.metric,
      m.unit,
      m.denomination,
      m.basis,
      m.measurementScope,
      m.startUs,
      m.endUs
    ])
    const existing = grouped.get(key)
    if (existing) {
      existing.witnesses.push(hit)
    } else {
      grouped.set(key, {
        key,
        metricLabel: m.metric,
        periodLabel: formatObservationPeriod(m.startUs, m.endUs),
        basisLabel: m.basis,
        scopeLabel: m.measurementScope,
        witnesses: [hit]
      })
    }
  }
  const contestedGroups = [...grouped.values()].map((group) => ({
    ...group,
    witnesses: [...group.witnesses].sort(sortWitnesses)
  }))
  contestedStatements.sort(sortWitnesses)
  return { contestedGroups, contestedStatements }
}
