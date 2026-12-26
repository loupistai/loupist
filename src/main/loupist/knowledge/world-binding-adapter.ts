import { requireThat } from '../contract'
import type { bindingLinks } from './identity-policy'
import {
  listingAnchor,
  ambiguousName,
  issuerForRef,
  issuerNames,
  type IssuerLookup
} from '../asset-cache/issuer-lookup'
import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import type {
  BoundEntity,
  BoundObservation,
  EntityRef,
  PortableDimension,
  WorldBindingPort
} from '../../../shared/loupist/lens-wiki'
import { listingIdentity } from '../asset-cache/entity-ref'
import type { ImportedWorld } from './world-exchange'
import type { WorldSubject } from './world-binding-snapshot'

type Identifiers = NonNullable<EntityRef['identifiers']>
const precedence: (keyof Identifiers)[] = ['figi', 'isin', 'lei', 'listing', 'instrument']

function exact(a: Identifiers, b: Identifiers, method: keyof Identifiers) {
  switch (method) {
    case 'figi':
      return !!a.figi && a.figi.value === b.figi?.value && a.figi.level === b.figi.level
    case 'isin':
    case 'lei':
      return !!a[method] && a[method].toUpperCase() === b[method]?.toUpperCase()
    case 'listing': {
      const x = a.listing && listingIdentity(a.listing)
      const y = b.listing && listingIdentity(b.listing)
      return (
        !!x &&
        !!y &&
        x.market === y.market &&
        x.ticker === y.ticker &&
        (!a.listing?.shareClass ||
          !b.listing?.shareClass ||
          a.listing.shareClass === b.listing?.shareClass) &&
        (!a.listing?.currency || !b.listing?.currency || a.listing.currency === b.listing?.currency)
      )
    }
    case 'instrument': {
      const x = a.instrument,
        y = b.instrument
      return (
        !!x &&
        !!y &&
        x.category === y.category &&
        x.symbol === y.symbol &&
        x.network === y.network &&
        x.contract === y.contract &&
        (!x.contract || !!x.network)
      )
    }
  }
}

function aliases(ref: EntityRef) {
  const { listing, instrument } = ref.identifiers ?? {}
  const ticker = listing && norm(listingIdentity(listing)?.ticker ?? listing.ticker)
  const symbol = instrument && norm(instrument.symbol)
  return [ref.name, ...(ref.aliases ?? [])]
    .map(norm)
    .filter((name) => name && name !== ticker && name !== symbol)
}

function identifiers(ref: EntityRef) {
  const ids = ref.identifiers
  const listing = ids?.listing && listingIdentity(ids.listing)
  return {
    figi: ids?.figi?.value,
    isin: ids?.isin?.toUpperCase(),
    lei: ids?.lei?.toUpperCase(),
    listing: listing?.ticker,
    instrument: ids?.instrument?.symbol
  }
}

export function lookupTerms(ref: EntityRef, lookup?: IssuerLookup) {
  const issuer = issuerForRef(ref, lookup)
  const listed = ref.identifiers?.listing && listingIdentity(ref.identifiers.listing)
  return [
    ...(listed ? [`${listed.market}:${listed.ticker}`] : []),
    ...aliases(ref),
    ...(issuer ? [issuer[0], ...issuerNames(issuer[0], lookup)] : []),
    ...Object.values(identifiers(ref)).filter((v): v is string => !!v)
  ]
}

export type IdentityReviews = ReturnType<typeof bindingLinks>
const norm = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
export function matchIdentity(
  a: EntityRef,
  b: EntityRef,
  reviews?: IdentityReviews,
  lookup?: IssuerLookup
) {
  const first = norm(a.name),
    second = norm(b.name)
  const one = listingAnchor(first),
    two = listingAnchor(second)
  if (one && two && one !== two) {
    return
  }
  const separated = reviews?.separated
  if (reviews?.vetoes.get(first)?.has(second)) {
    return
  }
  if (
    first !== second &&
    !reviews?.groups.get(first)?.has(second) &&
    (separated?.has(first) || separated?.has(second))
  ) {
    return
  }
  const left = a.identifiers ?? {},
    right = b.identifiers ?? {}
  const overlap = precedence.filter((k) => left[k] && right[k])
  if (overlap.some((k) => !exact(left, right, k))) {
    return
  }
  const security = (x: Identifiers) => !!(x.figi || x.isin || x.listing || x.instrument)
  if (
    overlap.includes('listing') &&
    !overlap.includes('figi') &&
    !overlap.includes('isin') &&
    (left.figi || left.isin || right.figi || right.isin)
  ) {
    return
  }
  if (overlap.some((k) => k !== 'lei')) {
    return overlap[0]
  }
  if (
    reviews &&
    !left.instrument &&
    !right.instrument &&
    (!left.figi || left.figi.level === 'trading_venue') &&
    (!right.figi || right.figi.level === 'trading_venue')
  ) {
    const keys = (ref: EntityRef) => {
      const ids = ref.identifiers
      const listing = ids?.listing && listingIdentity(ids.listing)
      return [
        ids?.figi?.value,
        ids?.isin,
        ids?.lei,
        listing && `${listing.market}:${listing.ticker}`,
        !security(ids ?? {}) && !ids?.lei ? ref.name : undefined
      ]
        .filter((v): v is string => !!v)
        .map(norm)
    }
    if (keys(a).some((key) => keys(b).some((other) => reviews.groups.get(key)?.has(other)))) {
      return 'alias' as const
    }
  }
  if ((security(left) && security(right)) || left.instrument || right.instrument) {
    return
  }
  const x = issuerForRef(a, lookup),
    y = issuerForRef(b, lookup)
  if (x && y && x[0] !== y[0]) {
    return
  }
  if (security(left) || security(right)) {
    if ((x && x[3].length > 1) || (y && y[3].length > 1)) {
      return
    }
    const [plain, listed] = security(left) ? [b, a] : [a, b]
    const name = norm(plain.name)
    if (!plain.identifiers?.lei && !ambiguousName(name) && aliases(listed).includes(name)) {
      return 'alias' as const
    }
    if (x && x[0] === y?.[0] && x[3].length === 1 && (left.listing || right.listing)) {
      return 'alias' as const
    }
    return
  }
  if (overlap.includes('lei')) {
    return 'lei' as const
  }
  if ((first === second && !ambiguousName(first)) || reviews?.groups.get(first)?.has(second)) {
    return 'alias' as const
  }
  if (x && y && x[0] === y[0]) {
    return 'alias' as const
  }
  if (left.lei || right.lei || x || y) {
    return
  }
  if (ambiguousName(first) || ambiguousName(second)) {
    return
  }
  return aliases(a).includes(second) || aliases(b).includes(first) ? ('alias' as const) : undefined
}

function importedSubjects(world: ImportedWorld) {
  const index = new Map<string, WorldSubject>()
  for (const ref of world.entities) {
    index.set(ref.key, {
      localWorldId: `import:${world.sha256}:${ref.key}`,
      ref,
      observations: []
    })
  }
  for (const row of world.observations) {
    const { periodSelector: period } = row.dimension
    requireThat(period.mode === 'exact', 'invalid_period')
    const entity = index.get(row.from)
    requireThat(entity, 'invalid_entity')
    entity.observations.push({
      imported: true,
      restricted: true,
      sourceTitle: row.title,
      url: row.url,
      excerpt: row.excerpt,
      dimension: row.dimension,
      period: period.period,
      observedAt: row.recordedAt,
      value: row.value,
      contested: false
    })
  }
  return [...index.values()]
}

function observationKey(id: string, d: PortableDimension) {
  return JSON.stringify([id, d.metric, d.unit, d.currency])
}

export class WorldBindingAdapter implements WorldBindingPort {
  private readonly observations = new Map<string, BoundObservation[]>()
  private readonly index = new Map<string, WorldSubject[]>()
  private readonly subjects: Map<string, WorldSubject>

  constructor(
    native: WorldSubject[],
    imports: ImportedWorld[] = [],
    private readonly reviews?: IdentityReviews,
    private readonly lookup?: IssuerLookup
  ) {
    const subjects = [...native, ...imports.flatMap(importedSubjects)]
    this.subjects = new Map(subjects.map((row) => [row.localWorldId, row]))
    for (const row of subjects) {
      for (const observation of row.observations) {
        const key = observationKey(row.localWorldId, observation.dimension)
        const bucket = this.observations.get(key) ?? []
        bucket.push(observation)
        this.observations.set(key, bucket)
      }
      for (const term of new Set(lookupTerms(row.ref, this.lookup))) {
        const bucket = this.index.get(norm(term)) ?? []
        bucket.push(row)
        this.index.set(norm(term), bucket)
      }
    }
    if (this.subjects.size !== subjects.length) {
      throw new LoupistDomainError('duplicate_world_id')
    }
  }

  toSnapshot(): [WorldSubject[]] {
    return [[...this.subjects.values()]]
  }

  resolveEntity(ref: EntityRef): BoundEntity {
    const display = ({ localWorldId, ref }: WorldSubject) => ({
      localWorldId,
      displayLabel: ref.name
    })
    const terms = lookupTerms(ref, this.lookup)
    const expanded = terms.flatMap((term) => [
      term,
      ...(this.reviews?.groups.get(norm(term)) ?? [])
    ])
    const rows = [...new Set(expanded.flatMap((term) => this.index.get(norm(term)) ?? []))]
    const matches = rows.filter((row) => matchIdentity(ref, row.ref, this.reviews, this.lookup))
    if (matches.length > 1) {
      return { status: 'ambiguous', candidates: matches.map(display) }
    }
    if (!matches.length) {
      return { status: 'unbound' }
    }
    return {
      status: 'bound',
      ...display(matches[0]),
      matchedBy: matchIdentity(ref, matches[0].ref, this.reviews, this.lookup) ?? 'alias'
    }
  }

  getObservations(localWorldId: string, d?: PortableDimension): BoundObservation[] {
    if (!d) {
      return this.subjects.get(localWorldId)?.observations ?? []
    }
    const rows = this.observations.get(observationKey(localWorldId, d)) ?? []
    return rows.filter(
      ({ dimension: m, period }) =>
        d.metric === m.metric &&
        d.unit === m.unit &&
        d.currency === m.currency &&
        (d.basis === undefined || d.basis === m.basis) &&
        (d.measurementScope === undefined || d.measurementScope === m.measurementScope) &&
        (d.shareClass === undefined || d.shareClass === (m.shareClass ?? null)) &&
        (d.periodSelector.mode === 'latest' || d.periodSelector.period === period)
    )
  }
}
