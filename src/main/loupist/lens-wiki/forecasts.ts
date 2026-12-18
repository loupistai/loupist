import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { forecastHistory } from '../../../shared/loupist/forecast-history'
import {
  evolutionEntry,
  type EvolutionEntry,
  type LensPage
} from '../../../shared/loupist/lens-page'
import type { LensRequest } from '../../../shared/loupist/lens-request'
import { requireThat } from '../contract'
import { citationRefs } from './guards'
import { pickDraft } from './page-input'
import type { LensLibrary } from './store'

export function visibleEvolution(lib: LensLibrary, page: LensPage, desktop: boolean) {
  const refs = new Set(citationRefs(pickDraft(page, desktop).body))
  const hiddenReviews = new Set<string>()
  if (!desktop) {
    for (const e of lib.evolution) {
      if (
        e.pageId === page.id &&
        e.author === 'agent' &&
        e.prediction?.kind === 'review' &&
        e.citationIds.some((ref) => !refs.has(ref))
      ) {
        hiddenReviews.add(e.prediction.forecastId)
      }
    }
  }
  const visible = new Set<string>()
  const entries: EvolutionEntry[] = []
  for (const item of lib.evolution) {
    if (item.pageId !== page.id || (!desktop && item.author !== 'agent')) {
      continue
    }
    const ids = item.citationIds.filter((id) => refs.has(id))
    const p = item.prediction
    if (
      !desktop &&
      p &&
      (ids.length !== item.citationIds.length ||
        (p.kind === 'forecast'
          ? hiddenReviews.has(item.id)
          : !visible.has(p.forecastId) || (p.replaces && !visible.has(p.replaces))))
    ) {
      continue
    }
    visible.add(item.id)
    entries.push(desktop ? item : { ...item, citationIds: ids })
  }
  return entries
}

export function readForecasts(
  lib: LensLibrary,
  head: LensPage,
  desktop: boolean,
  request: LensRequest
) {
  requireThat(head.kind === 'thesis' && !head.archived, 'missing')
  const { asOf, brief } = z
    .strictObject({
      asOf: z.iso.datetime({ offset: true }).optional(),
      brief: z.boolean().optional()
    })
    .parse(request.input ?? {})
  const now = asOf ? Date.parse(asOf) : Date.now()
  requireThat(now <= Date.now(), 'invalid_range')
  return forecastHistory(
    visibleEvolution(lib, head, desktop),
    now,
    request.limit ?? 3,
    request.query,
    brief
  )
}

function checkSources(lib: LensLibrary, entry: EvolutionEntry, until: number, since?: number) {
  const sources = lib.citations.filter(
    (c) => c.pageIds.includes(entry.pageId) && entry.citationIds.includes(c.id)
  )
  const times = sources.map((source) => {
    requireThat(
      source.sourceType !== 'wiki' && source.sourceType !== 'method' && source.publishedAt,
      'invalid_citation'
    )
    const time = Date.parse(source.publishedAt)
    const dateOnly = source.publishedAt.length === 10
    requireThat(time + (dateOnly ? 86399999 : 0) <= until, 'invalid_citation')
    return time
  })
  requireThat(
    times.length > 0 &&
      times.length === entry.citationIds.length &&
      (since === undefined || times.some((time) => time >= since)),
    'invalid_citation'
  )
}

function validatePrediction(lib: LensLibrary, item: EvolutionEntry, entries: EvolutionEntry[]) {
  const p = item.prediction
  requireThat(p && item.summary.trim(), 'invalid_lens_request')
  const now = Date.parse(item.recordedAt)
  if (p.kind === 'forecast') {
    requireThat(Date.parse(p.cutoff) <= now && now < Date.parse(p.dueAt), 'invalid_range')
    checkSources(lib, item, Date.parse(p.cutoff))
    const targets = new Set(p.estimates.map((e) => e.target))
    requireThat(
      !entries.some(
        ({ prediction: old }) =>
          old?.kind === 'forecast' &&
          Date.parse(old.cutoff) === Date.parse(p.cutoff) &&
          Date.parse(old.dueAt) === Date.parse(p.dueAt) &&
          old.estimates.some((e) => targets.has(e.target))
      ),
      'conflict'
    )
    return
  }
  const original = entries.find((e) => e.id === p.forecastId)?.prediction
  requireThat(original?.kind === 'forecast', 'missing')
  const latest = entries.findLast(
    ({ prediction: old }) => old?.kind === 'review' && old.forecastId === p.forecastId
  )
  requireThat(latest?.id === p.replaces, 'conflict')
  const due = Date.parse(original.dueAt)
  const observed = Date.parse(p.observedAt)
  requireThat(due <= observed && observed <= now, 'invalid_range')
  requireThat(
    original.estimates.length === p.outcomes.length &&
      original.estimates.every((e) => p.outcomes.some((o) => o.target === e.target)),
    'invalid_lens_request'
  )
  checkSources(lib, item, observed, due)
}

export function addEvolution(
  lib: LensLibrary,
  head: LensPage,
  actor: 'user' | 'agent',
  input: LensRequest['input']
) {
  const entry = evolutionEntry
    .pick({ summary: true, citationIds: true, prediction: true, revision: true })
    .extend({ citationIds: evolutionEntry.shape.citationIds.max(128) })
    .parse({
      citationIds: [],
      ...input,
      ...(input?.prediction === undefined && { revision: head.revision })
    })
  const refs = citationRefs(pickDraft(head, actor === 'user').body)
  requireThat(
    entry.citationIds.every((c) => refs.includes(c)),
    'invalid_citation'
  )
  const item = evolutionEntry.parse({
    ...entry,
    id: randomUUID(),
    pageId: head.id,
    author: actor,
    recordedAt: new Date().toISOString()
  })
  if (entry.prediction) {
    requireThat(head.kind === 'thesis', 'invalid_lens_request')
    const entries = visibleEvolution(lib, head, actor === 'user').filter(
      (e) => e.author === actor && e.prediction
    )
    const saved = entries.find(
      (e) =>
        e.summary === entry.summary &&
        e.revision === entry.revision &&
        isDeepStrictEqual(e.prediction, entry.prediction) &&
        isDeepStrictEqual(e.citationIds, entry.citationIds)
    )
    if (saved) {
      return saved
    }
    requireThat(head.revision === entry.revision, 'lens_revision_conflict')
    const p = entry.prediction
    if (p.kind === 'review') {
      requireThat(
        entries.some((e) => e.id === p.forecastId) &&
          (!p.replaces || entries.some((e) => e.id === p.replaces)),
        'missing'
      )
    }
    validatePrediction(
      lib,
      item,
      lib.evolution.filter((e) => e.pageId === head.id && e.author === actor && e.prediction)
    )
  }
  lib.evolution.push(item)
  return item
}
