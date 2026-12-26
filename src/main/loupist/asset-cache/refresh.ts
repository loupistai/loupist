import {
  requestFor,
  responseJobs,
  validateJob,
  type OpenFigiTransport,
  type NormalizedQuery
} from './openfigi'
import { freshMs, missMs, fromProvider, type AssetLookup } from './evidence'
import type { AssetStorage, CacheKey, Update } from './store'

export type Item = { query: NormalizedQuery; key: CacheKey; expected: number; local: AssetLookup }
export type Check = { signal: AbortSignal; verify: () => void }

export class OpenFigiRefresh {
  private readonly cooldown = new Map<string, number>()

  constructor(
    private readonly store: AssetStorage,
    private readonly transport: OpenFigiTransport | undefined,
    private readonly now: () => number,
    private readonly sharedBudget = false
  ) {}

  async fetch(items: Item[], check: Check, atomic: boolean): Promise<AssetLookup[]> {
    const queries = items.map((i) => i.query)
    const request = requestFor(queries)
    const fallback = ({ local }: Item) =>
      local.status === 'candidates' ? local.evidence : local.lastKnown
    const failed = (
      reason: Extract<AssetLookup, { status: 'pending' }>['reason'],
      retryAt?: number
    ) =>
      items.map((item): AssetLookup => ({
        status: 'pending',
        reason,
        retryAt,
        lastKnown: fallback(item)
      }))
    const { transport } = this
    if (!transport) {
      return failed('offline')
    }
    const until = this.cooldown.get(request.url)
    if (until !== undefined && until > this.now()) {
      return failed('rate-limit', until)
    }
    const budget = { op: 'hints' as const, scope: items[0].key.scope, bucket: request.url }
    const { retryAt } = this.sharedBudget ? await this.store.request(budget, check.signal) : {}
    if (retryAt && retryAt > this.now()) {
      return failed('rate-limit', retryAt)
    }
    const signal = AbortSignal.any([check.signal, AbortSignal.timeout(20_000)])
    check.verify()
    let response: Awaited<ReturnType<OpenFigiTransport>>
    try {
      response = await transport(request, signal)
      signal.throwIfAborted()
    } catch {
      check.verify()
      return failed('transport')
    }
    check.verify()
    const at = this.now()
    if (response.status === 429) {
      const delay = response.retryAfterMs
      const retryAt = Math.max(
        this.cooldown.get(request.url) ?? at,
        at + (delay !== undefined && Number.isFinite(delay) && delay >= 0 ? delay : 60_000)
      )
      this.cooldown.set(request.url, retryAt)
      if (this.sharedBudget) {
        await this.store.request({ ...budget, cooldown: retryAt }, check.signal)
      }
      return failed('rate-limit', retryAt)
    }
    if (response.status !== 200) {
      return failed('transport')
    }
    const jobs = responseJobs(response.body, queries)
    const outcomes = items.map((item, i) => validateJob(item.query, jobs[i]))
    const update = (item: Item, i: number, kind: 'candidates' | 'miss'): Update => ({
      query: item.key.query,
      expected: item.expected,
      observation: {
        kind,
        raw: JSON.stringify(jobs[i]),
        at,
        until: at + (kind === 'miss' ? missMs : freshMs)
      }
    })
    const persist = (updates: Update[]) => {
      check.verify()
      return this.store.request(
        { op: 'append', scope: items[0].key.scope, updates, independent: !atomic },
        check.signal
      )
    }
    if (atomic) {
      const complete = outcomes.filter((result) => result?.kind === 'candidates')
      if (complete.length !== items.length || complete.some((result) => result.partial)) {
        return failed('incomplete-snapshot')
      }
      const { rows } = await persist(items.map((item, i) => update(item, i, 'candidates')))
      if (rows.length !== items.length) {
        return items.map(() => ({ status: 'pending', reason: 'superseded' }))
      }
      return rows.map((row, i) => fromProvider(complete[i], at, row.revision))
    }
    const updates: Update[] = []
    const results = items.map((item, i) => {
      const result = outcomes[i]
      const lastKnown = fallback(item)
      if (!result) {
        return { status: 'pending', reason: 'invalid-response', lastKnown } as const
      }
      if (
        result.kind === 'candidates' &&
        (result.damaged || (result.partial && lastKnown && !lastKnown.partial))
      ) {
        return fromProvider(result, at, null)
      }
      const slot = updates.length
      updates.push(update(item, i, result.kind))
      return { slot, result, lastKnown }
    })
    const { batch } = updates.length ? await persist(updates) : { batch: [] }
    if (batch?.length !== updates.length) {
      throw new Error('Asset cache unavailable')
    }
    return results.map((outcome): AssetLookup => {
      if (outcome.status !== undefined) {
        return outcome
      }
      const [row] = batch[outcome.slot].rows
      return row
        ? fromProvider(outcome.result, at, row.revision, outcome.lastKnown)
        : { status: 'pending', reason: 'superseded' }
    })
  }
}
