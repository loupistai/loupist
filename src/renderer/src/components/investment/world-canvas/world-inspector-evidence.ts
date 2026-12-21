import type { Translate } from '@/i18n/use-translate'
import { fence, restricted } from '../../../../../shared/loupist/world-disclosure'
import type { WorldHit } from '../../../../../shared/loupist/world-query'
import {
  formatAuthorityLabel,
  formatObservationAmount,
  formatObservationPeriod
} from './world-authority'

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

// Only a hit carries its own disclosure policy. Projected labels may mix origins.
function draftCitation(hit: WorldHit, t: Translate): string {
  if (restricted(hit.originTaintJson)) {
    return hit.revisionId
  }
  const obs = hit.observation
  const value = obs
    ? [
        obs.measurement.metric,
        formatObservationPeriod(obs.measurement.startUs, obs.measurement.endUs),
        formatObservationAmount(obs)
      ].join(' ')
    : ''
  const statement = [hit.from, hit.relation, hit.to].join(' ')
  const summary = [statement, value, hit.excerpt === statement ? '' : hit.excerpt.slice(0, 140)]
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 240)
  if (fence(summary).length > 400) {
    return hit.revisionId
  }
  return `[${hit.revisionId} · ${formatAuthorityLabel(hit.authorityRank, t, Boolean(hit.url))}] ${summary}`
}

export function buildAskAgentDraft(args: {
  citations: readonly WorldHit['citation'][]
  contestedGroups: readonly ContestedWitnessGroup[]
  contestedStatements: readonly WorldHit[]
  evidenceHits: readonly WorldHit[]
  t: Translate
}): string {
  const { t } = args
  const contested = t('investment.worldCanvas.contestedLabel', 'Contested')
  const lines: string[] = []
  for (const group of args.contestedGroups.slice(0, 2)) {
    lines.push(contested, ...group.witnesses.slice(0, 3).map((hit) => draftCitation(hit, t)))
  }
  for (const hit of args.contestedStatements.slice(0, 2)) {
    lines.push(contested, draftCitation(hit, t))
  }
  for (const hit of args.evidenceHits.slice(0, 3)) {
    lines.push(draftCitation(hit, t))
  }
  if (!lines.length) {
    lines.push(...args.citations.map(({ revisionId }) => revisionId))
  }
  const prompt = t(
    'investment.worldCanvas.askPromptFooter',
    'Review the cited sources and highlight any unresolved discrepancies.'
  )
  const budget = 1200 - prompt.length - 1
  while (lines.length && fence(lines.join('\n')).length > budget) {
    lines.pop()
  }
  return `${fence(lines.join('\n'))}\n${prompt}`
}
