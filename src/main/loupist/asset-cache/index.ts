import type { WorkerThreadFactory } from '../../worker-threads/worker-thread-transport'
import { AssetStore, type AssetStorage } from './store'
import { OpenFigiRefresh, type Item, type Check } from './refresh'
import {
  normalizeAssetQuery,
  type AssetQuery,
  type MappingQuery,
  type NormalizedQuery,
  type OpenFigiTransport
} from './openfigi'
import { freshMs, localLookup, revision, type AssetLookup, type AssetRevision } from './evidence'

export { normalizeAssetQuery } from './openfigi'
export type {
  AssetQuery,
  MappingQuery,
  NormalizedQuery,
  AssetCandidate,
  OpenFigiRequest,
  OpenFigiTransport
} from './openfigi'
export type { AssetLookup, AssetRevision, CandidateEvidence } from './evidence'

/** Bind one immutable host grant to one scope and abort its signal when the authority changes. */
export type AssetGrant = Readonly<{ scope: string; signal: AbortSignal }>
export type LookupMode = 'local' | 'public' | 'refresh'
export type MappingMode = LookupMode | 'refresh-snapshot'
export type AssetCacheOptions = {
  worker: WorkerThreadFactory | AssetStorage
  /** Resolve the live host grant by identity. Approve exact public fields for each outbound mode. */
  authorize: (
    grant: AssetGrant,
    query: NormalizedQuery,
    action: MappingMode | 'history' | 'invalidate'
  ) => boolean
  /** POST exactly once, without redirects, and honor the abort signal. No transport means offline. */
  sharedBudget?: boolean
  transport?: OpenFigiTransport
  /** Signed, safe integer milliseconds since the Unix epoch with room for a full day of freshness. */
  now?: () => number
}

type Batch = {
  grant: AssetGrant
  scope: string
  mode: MappingMode
  snapshot?: string
  results: Map<string, Promise<AssetLookup>>
}

function isLookupMode(mode: unknown): mode is LookupMode {
  return mode === 'local' || mode === 'public' || mode === 'refresh'
}

export class AssetCache {
  private readonly store: AssetStorage
  private readonly now: () => number
  private readonly lifetime = new AbortController()
  private readonly active = new Set<Batch>()
  private readonly provider: OpenFigiRefresh
  private closing?: Promise<void>

  constructor(private readonly options: AssetCacheOptions) {
    this.store =
      typeof options.worker === 'function' ? new AssetStore(options.worker) : options.worker
    const now = options.now ?? Date.now
    this.now = () => {
      const at = now()
      if (!Number.isSafeInteger(at) || at > Number.MAX_SAFE_INTEGER - freshMs) {
        throw new RangeError('Invalid asset cache clock')
      }
      return at
    }
    this.provider = new OpenFigiRefresh(
      this.store,
      options.transport,
      this.now,
      options.sharedBudget
    )
  }

  close() {
    this.lifetime.abort()
    this.closing ??= this.store.close()
    return this.closing
  }

  private guard(
    grant: AssetGrant,
    queries: readonly NormalizedQuery[],
    action: Parameters<AssetCacheOptions['authorize']>[2]
  ): Check {
    const { scope, signal } = grant
    const active = AbortSignal.any([signal, this.lifetime.signal])
    const verify = () => {
      if (
        typeof scope !== 'string' ||
        !scope.trim() ||
        scope.length > 256 ||
        !scope.isWellFormed() ||
        /\p{Cc}/u.test(scope) ||
        !queries.every((q) => this.options.authorize(grant, q, action) === true) ||
        grant.scope !== scope ||
        grant.signal !== signal ||
        active.aborted
      ) {
        throw new Error('Asset access revoked')
      }
    }
    verify()
    return { signal: active, verify }
  }

  async history(
    grant: AssetGrant,
    input: AssetQuery,
    before = Number.MAX_SAFE_INTEGER
  ): Promise<readonly AssetRevision[]> {
    const q = normalizeAssetQuery(input)
    const check = this.guard(grant, [q], 'history')
    const { rows } = await this.store.request(
      { scope: grant.scope, query: JSON.stringify(q), op: 'history', before },
      check.signal
    )
    const result = rows.map((row) => revision(q, row))
    check.verify()
    return result
  }

  async invalidate(grant: AssetGrant, input: AssetQuery): Promise<void> {
    const q = normalizeAssetQuery(input)
    const check = this.guard(grant, [q], 'invalidate')
    const at = this.now()
    const query = JSON.stringify(q)
    for (const batch of this.active) {
      if (batch.scope === grant.scope && batch.results.has(query)) {
        if (batch.snapshot) {
          batch.results.clear()
        } else {
          batch.results.delete(query)
        }
      }
    }
    await this.store.request(
      {
        scope: grant.scope,
        op: 'append',
        updates: [{ query, observation: { kind: 'invalidated', at, until: at, raw: null } }]
      },
      check.signal
    )
    check.verify()
  }

  async lookupBatch(grant: AssetGrant, inputs: readonly NormalizedQuery[]) {
    if (inputs.length > 2048) {
      throw new Error('Too many asset lookups')
    }
    const queries = inputs.map(normalizeAssetQuery)
    const check = this.guard(grant, queries, 'local')
    const results = await this.run(grant, queries, 'local', check)
    check.verify()
    return results
  }

  async lookup(
    grant: AssetGrant,
    input: AssetQuery,
    mode: LookupMode = 'local'
  ): Promise<AssetLookup> {
    if (!isLookupMode(mode)) {
      throw new Error('Invalid lookup mode')
    }
    const query = normalizeAssetQuery(input)
    const check = this.guard(grant, [query], mode)
    const [result] = await this.run(grant, [query], mode, check)
    check.verify()
    return result
  }

  /** Independent jobs by default. refresh-snapshot replaces the whole requested set or none of it. */
  async map(
    grant: AssetGrant,
    inputs: readonly MappingQuery[],
    mode: MappingMode = 'local'
  ): Promise<readonly AssetLookup[]> {
    if (!isLookupMode(mode) && mode !== 'refresh-snapshot') {
      throw new Error('Invalid mapping mode')
    }
    if (!Array.isArray(inputs) || !inputs.length || inputs.length > 10) {
      throw new Error('Expected one to ten mapping jobs')
    }
    const queries = Array.from(inputs, normalizeAssetQuery)
    if (queries.some((q) => q.kind === 'english-name')) {
      throw new Error('Expected mapping identifiers')
    }
    const check = this.guard(grant, queries, mode)
    const results = await this.run(grant, queries, mode, check)
    check.verify()
    return results
  }

  private async run(
    grant: AssetGrant,
    queries: NormalizedQuery[],
    mode: MappingMode,
    check: Check
  ) {
    const scope = grant.scope
    const keys = queries.map((q) => JSON.stringify(q))
    const unique = new Map(queries.map((q, i) => [keys[i], q]))
    const snapshot = mode === 'refresh-snapshot' ? JSON.stringify(keys) : undefined
    const results = new Map<string, Promise<AssetLookup>>()
    for (const batch of this.active) {
      if (
        batch.grant === grant &&
        batch.scope === scope &&
        batch.mode === mode &&
        batch.snapshot === snapshot
      ) {
        for (const key of keys) {
          const existing = batch.results.get(key)
          if (existing) {
            results.set(key, existing)
            unique.delete(key)
          }
        }
      }
    }
    const batch = { grant, scope, mode, snapshot, results }
    this.active.add(batch)
    try {
      if (unique.size) {
        const work = this.resolve(batch, Array.from(unique), check)
        Array.from(unique.keys()).forEach((key, i) =>
          results.set(
            key,
            work.then((values) => values[i])
          )
        )
      }
      const values = await Promise.all(keys.map((key) => Promise.resolve(results.get(key))))
      return values.map((value, i): AssetLookup =>
        value && results.has(keys[i]) ? value : { status: 'pending', reason: 'superseded' }
      )
    } finally {
      this.active.delete(batch)
    }
  }

  private async resolve(batch: Batch, entries: [string, NormalizedQuery][], check: Check) {
    const { batch: reads } = await this.store.request(
      { op: 'readBatch', scope: batch.scope, queries: entries.map(([encoded]) => encoded) },
      check.signal
    )
    if (!reads || reads.length !== entries.length) {
      throw new Error('Asset cache unavailable')
    }
    check.verify()
    const items = await Promise.all(
      entries.map(async ([encoded, query], index): Promise<Item> => {
        const key = { scope: batch.scope, query: encoded }
        const { rows, evicted } = reads[index]
        const local = await localLookup(query, rows, this.now(), evicted !== undefined)
        return { key, query, expected: evicted ?? rows[0]?.revision ?? 0, local }
      })
    )
    check.verify()
    const send = items.filter(({ key, local }) => {
      if (!batch.results.has(key.query)) {
        return false
      }
      const fresh =
        local.status === 'miss' ||
        (local.status === 'candidates' && !local.evidence.stale && !local.evidence.refreshDue)
      return !!batch.snapshot || batch.mode === 'refresh' || (batch.mode === 'public' && !fresh)
    })
    if (!send.length) {
      return items.map((item) => item.local)
    }
    const answers = await this.provider.fetch(send, check, !!batch.snapshot)
    return items.map((item) => {
      const index = send.indexOf(item)
      return index === -1 ? item.local : answers[index]
    })
  }
}
