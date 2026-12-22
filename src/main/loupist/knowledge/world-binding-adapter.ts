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
        (!a.listing?.shareClass || a.listing.shareClass === b.listing?.shareClass) &&
        (!a.listing?.currency || a.listing.currency === b.listing?.currency)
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
  const normalize = (name: string) =>
    name.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
  const ticker = listing && normalize(listingIdentity(listing)?.ticker ?? listing.ticker)
  const symbol = instrument && normalize(instrument.symbol)
  return [ref.name, ...(ref.aliases ?? [])]
    .map(normalize)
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

export function lookupTerms(ref: EntityRef) {
  return [...aliases(ref), ...Object.values(identifiers(ref)).filter((v): v is string => !!v)]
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
    if (period.mode !== 'exact') {
      throw new LoupistDomainError('invalid_period')
    }
    index.get(row.from)!.observations.push({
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

  constructor(native: WorldSubject[], imports: ImportedWorld[] = []) {
    const subjects = [...native, ...imports.flatMap(importedSubjects)]
    this.subjects = new Map(subjects.map((row) => [row.localWorldId, row]))
    for (const row of subjects) {
      for (const observation of row.observations) {
        const key = observationKey(row.localWorldId, observation.dimension)
        const bucket = this.observations.get(key) ?? []
        bucket.push(observation)
        this.observations.set(key, bucket)
      }
      for (const term of new Set(lookupTerms(row.ref))) {
        const bucket = this.index.get(term) ?? []
        bucket.push(row)
        this.index.set(term, bucket)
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
    const ids = ref.identifiers ?? {}
    const keys = precedence.filter((k) => ids[k])
    const display = ({ localWorldId, ref }: WorldSubject) => ({
      localWorldId,
      displayLabel: ref.name
    })
    const names = new Set(aliases(ref))
    const primary = identifiers(ref)[keys[0]]
    const terms = keys.length ? (primary ? [primary] : []) : [...names]
    const rows = [...new Set(terms.flatMap((term) => this.index.get(term) ?? []))]
    const matches = rows.filter(({ ref }) =>
      keys.length
        ? keys.every((method) => exact(ids, ref.identifiers ?? {}, method))
        : aliases(ref).some((name) => names.has(name))
    )
    if (matches.length > 1) {
      return { status: 'ambiguous', candidates: matches.map(display) }
    }
    if (!matches.length) {
      return { status: 'unbound' }
    }
    return { status: 'bound', ...display(matches[0]), matchedBy: keys[0] ?? 'alias' }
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
