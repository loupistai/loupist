import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import issuers from '../../../../crates/loupist-knowledge/data/global_issuers.v1.json'
import { entityRef, type BoundObservation, type EntityRef } from '../../../shared/loupist/lens-wiki'
import type { WorldHit } from '../../../shared/loupist/world-query'
import { restricted } from '../../../shared/loupist/world-disclosure'
import { lookupTerms } from './world-binding-adapter'
import { marketMic } from '../asset-cache/entity-ref'
import { KnowledgeFailure } from '../knowledge-boundary'
import { requireThat } from '../contract'
import type { Access, desktopReader } from '../workspace-access'
import { authorized } from '../world/publisher'
import type { ImportedWorld } from './world-exchange'

export type WorldSubject = {
  localWorldId: string
  ref: EntityRef
  observations: BoundObservation[]
}

export async function worldHits(
  access: Access,
  signal: AbortSignal,
  desktop: boolean,
  chat?: boolean,
  refs?: EntityRef[]
) {
  requireThat(access.current() && !signal.aborted, 'denied')
  try {
    await lstat(join(access.directory, 'loupist', 'knowledge-v1.sqlite'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      if (refs?.length) {
        throw new KnowledgeFailure('setup-required')
      }
      return []
    }
    throw error
  }
  const workspace = await import('../workspace-access')
  const reader = workspace.desktopReader(access, signal)
  if (refs) {
    const terms = new Set<string>()
    for (const term of refs.flatMap(lookupTerms)) {
      terms.add(term)
      for (const id of catalogIdsByTerm.get(term) ?? []) {
        terms.add(id)
      }
    }
    return reader('world', async (ctx) => {
      const { hits } = await authorized(
        ctx,
        {
          scope: ctx.scope,
          purpose: 'graph',
          passive: true,
          bindingTerms: [...terms],
          retrieval: { request: { mode: 'neighborhood' }, desktop, chat }
        },
        signal
      )
      ctx.check()
      requireThat(hits, 'unavailable')
      return hits
    })
  }
  return authorizedWorldHits(reader, signal, desktop, chat)
}

export async function authorizedWorldHits(
  reader: ReturnType<typeof desktopReader>,
  signal: AbortSignal,
  desktop: boolean,
  chat?: boolean
) {
  return reader('world', async (ctx) => {
    const rows: WorldHit[] = []
    let generation: number | undefined
    let cursor: number | undefined
    do {
      const request = { mode: 'neighborhood' as const, limit: 500, cursor, generation }
      const { page } = await authorized(
        ctx,
        {
          scope: ctx.scope,
          purpose: 'graph',
          passive: true,
          retrieval: { request, desktop, chat }
        },
        signal
      )
      ctx.check()
      requireThat(page && (generation === undefined || page.generation === generation), 'stale')
      generation = page.generation
      rows.push(...page.hits)
      const next = page.cursor
      requireThat(next === null || next > (cursor ?? 0), 'stale')
      cursor = next ?? undefined
      requireThat(rows.length <= 200_000 && (cursor ?? 0) <= 400_000, 'too_many_figures')
    } while (cursor !== undefined)
    return rows
  })
}

// Reconstruct only the public starter pack IDs used by ingest/resolve.rs, never private asset aliases.
function assetId(level: string, ...parts: string[]) {
  return createHash('sha256')
    .update(JSON.stringify(['aie.knowledge.v1', level, parts]))
    .digest('hex')
    .slice(0, 32)
}

const catalog = new Map<string, Omit<EntityRef, 'key'>>()
for (const issuer of issuers) {
  const id = assetId('issuer', issuer.lei)
  const name = issuer.aliases[0].name
  const aliases = [...new Set(issuer.aliases.map((a) => a.name))]
  catalog.set(id, { name, aliases, identifiers: { lei: issuer.lei } })
  for (const listing of issuer.listings) {
    const { venue, ticker, currency, terms, symbol } = listing
    const security = assetId('security', id, terms)
    catalog.set(assetId('listing', security, venue, ticker, currency), {
      name: symbol,
      aliases,
      identifiers: { listing: { mic: marketMic(venue), ticker, currency, shareClass: terms } }
    })
  }
}

const catalogIdsByTerm = new Map<string, string[]>()
for (const [id, ref] of catalog) {
  for (const term of new Set(lookupTerms({ key: id, ...ref }))) {
    const ids = catalogIdsByTerm.get(term) ?? []
    ids.push(id)
    catalogIdsByTerm.set(term, ids)
  }
}

function periodOf(startUs: number, endUs: number) {
  const date = new Date(startUs / 1000)
  const iso = date.toISOString().slice(0, 10)
  requireThat(Date.parse(iso) * 1000 === startUs, 'invalid_period')
  if (endUs === startUs + 86_400_000_000) {
    return iso
  }
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth()
  if (date.getUTCDate() === 1) {
    for (const length of [1, 3, 12]) {
      if (month % length === 0 && Date.UTC(year, month + length, 1) * 1000 === endUs) {
        return length === 12
          ? String(year)
          : length === 3
            ? `${year}-Q${1 + month / 3}`
            : iso.slice(0, 7)
      }
    }
  }
  throw new Error('invalid_period')
}

function extendIdentifiers(
  ref: EntityRef,
  identifiers: EntityRef['identifiers'],
  nameOnly = false
) {
  if (!identifiers) {
    return
  }
  const previous = ref.identifiers
  ref.identifiers = { ...previous, ...identifiers }
  if (nameOnly && previous?.instrument) {
    ref.identifiers.instrument = previous.instrument
  }
  if (identifiers.listing && previous?.listing) {
    ref.identifiers.listing = { ...previous.listing, ...identifiers.listing }
  }
}

export function projectWorld(hits: readonly WorldHit[], includeLocal: boolean) {
  const subjects = new Map<string, WorldSubject>()
  const facts: ImportedWorld['facts'] = []
  function alias(ref: EntityRef, name: string) {
    if (ref.name !== name && !ref.aliases?.includes(name)) {
      ref.aliases ??= []
      ref.aliases.push(name)
    }
  }
  function enroll(localWorldId: string, name: string) {
    const prior = subjects.get(localWorldId)
    if (prior) {
      alias(prior.ref, name)
      return prior
    }
    const row: WorldSubject = {
      localWorldId,
      ref: { key: `e${subjects.size + 1}`, name },
      observations: []
    }
    subjects.set(localWorldId, row)
    return row
  }
  for (const hit of hits) {
    const hidden = restricted(hit.originTaintJson)
    if (!includeLocal && hidden) {
      continue
    }
    const { excerpt, title, recordedAt, relation, observation } = hit
    requireThat(
      createHash('sha256').update(excerpt).digest('hex') === hit.citation.selectedDigest,
      'invalid_witness'
    )
    const name = observation && hit.rawRow?.find((field) => field.name === 'entity')?.value
    const subject = enroll(hit.fromId, name || hit.citation.cell?.subjectName || hit.from)
    if (!observation) {
      const target = hit.toId ? { to: enroll(hit.toId, hit.to).ref.key } : { object: hit.to }
      facts.push({
        from: subject.ref.key,
        relation,
        ...target,
        title,
        url: hit.url,
        excerpt,
        recordedAt
      })
      continue
    }
    requireThat(observation.complete, 'incomplete_figure')
    const m = observation.measurement
    const known = catalog.get(m.assetId)
    for (const name of known?.aliases ?? []) {
      alias(subject.ref, name)
    }
    extendIdentifiers(subject.ref, known?.identifiers)
    const nameOnly =
      !!name &&
      !hit.rawRow?.some(
        (field) => (field.name === 'symbol' || field.name === 'ticker') && field.value
      )
    extendIdentifiers(subject.ref, hit.identifiers, nameOnly)
    if (hit.citation.cell?.instrument && !subject.ref.identifiers) {
      const instrument = { category: hit.citation.cell.instrument, symbol: hit.from }
      const parsed = entityRef.safeParse({ ...subject.ref, identifiers: { instrument } })
      if (parsed.success) {
        subject.ref = parsed.data
      }
    }
    const period = periodOf(m.startUs, m.endUs)
    subject.observations.push({
      observedAt: recordedAt,
      period,
      value: observation.value.value,
      dimension: {
        metric: m.metric,
        unit: m.unit,
        basis: m.basis,
        measurementScope: m.measurementScope,
        ...(typeof m.denomination === 'object' ? { currency: m.denomination.currency } : {}),
        shareClass: hit.citation.cell?.shareClass ?? hit.identifiers?.listing?.shareClass ?? null,
        periodSelector: { mode: 'exact', period }
      },
      contested: hit.contested,
      sourceTitle: title,
      url: hit.url,
      excerpt,
      restricted: hidden
    })
  }
  return { subjects: [...subjects.values()], facts }
}
