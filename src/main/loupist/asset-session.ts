import type { NormalizedQuery, OpenFigiTransport } from './asset-cache/openfigi'
import { issuerBatch, catalogMatches } from './asset-cache/issuer-lookup'
import { profileStorage } from './storage/client'
import { listingQuery, lookupListingEvidence, openFigiPost } from './asset-cache/public-lookup'
import { randomUUID } from 'node:crypto'
import type * as z from 'zod'
import type {
  AssetMatch,
  AssetReply,
  WatchEntry,
  WatchChange,
  QuoteSnapshot
} from '../../shared/desktop-assets'
import { assetCommand } from './asset-command'
import { choiceMatches, choiceForReuse, watchEntries, type Choice } from './asset-selection'
import { AssetCache, type AssetCacheOptions, type AssetGrant } from './asset-cache'
import { accessWatchlist, StaleRevision, type SavedAsset } from './asset-watchlist'

export type AssetRoute = {
  scope: string
  quotes?: (entries: WatchEntry[]) => QuoteSnapshot
  onAdded?: (requestId: string, rowId: string, ticker?: string) => void
  signal: AbortSignal
  current(): boolean
  close(): void
}

class WithdrawnReference extends Error {}

export function createAssetProfile(
  directory: string,
  worker: AssetCacheOptions['worker'],
  publish?: (change: WatchChange) => void,
  transport: OpenFigiTransport = openFigiPost
) {
  const grants = new Map<AssetGrant, { current(): boolean; close(): void }>()
  let cache: AssetCache | undefined
  let stopped = false
  const pending = new Set<Promise<AssetReply | null>>()

  function connect(route: AssetRoute) {
    if (stopped || route.signal.aborted || !route.current()) {
      route.close()
      return null
    }
    const grantId = randomUUID()
    const grant = Object.freeze({ scope: route.scope, signal: route.signal })
    const choices = new Map<string, Choice>()
    function remember(choice: Choice) {
      const token = randomUUID()
      choices.set(token, choice)
      if (choices.size > 2048) {
        choices.delete(choices.keys().next().value!)
      }
      return token
    }
    function close() {
      if (!grants.delete(grant)) {
        return
      }
      choices.clear()
      route.close()
    }
    function current() {
      if (stopped || !grants.has(grant) || route.signal.aborted) {
        return false
      }
      if (!route.current()) {
        close()
        return false
      }
      return true
    }
    grants.set(grant, { current, close })
    route.signal.addEventListener('abort', close, { once: true })

    function assetCache() {
      if (!current()) {
        throw new Error('Denied')
      }
      cache ??= new AssetCache({
        sharedBudget: true,
        worker,
        transport,
        authorize: (request, _query, action) =>
          (action === 'local' || action === 'public') && grants.get(request)?.current() === true
      })
      return cache
    }
    const lookup = (query: NormalizedQuery, online = false) =>
      lookupListingEvidence(assetCache(), grant, query, online, current)
    async function evidence(figi: string, query?: NormalizedQuery) {
      const { listings } = await lookup(
        query ?? { kind: 'figi', value: figi, includeUnlistedEquities: false }
      )
      const found = listings.filter((row) => row.candidate.figi === figi)
      return found.length === 1 ? found[0] : undefined
    }

    let watched: WatchEntry[] = []
    const quotes = () => (current() && watched.length ? route.quotes?.(watched) : undefined)

    async function run(
      request: z.infer<typeof assetCommand>,
      requestId: string
    ): Promise<AssetReply | null> {
      if (!current()) {
        return null
      }
      if (request.action === 'search') {
        const matches: AssetMatch[] = []
        const lookupRows = await issuerBatch(profileStorage(directory), route.signal, [
          request.query
        ])
        const issuers = catalogMatches(request.query, request.limit, lookupRows)
        const query = listingQuery(request)
        if (!query || (request.limit ?? 1) < 1) {
          return { action: 'matches', grantId, matches, issuers, lookup: 'invalid' }
        }
        const { listings, status } = await lookup(query, request.online === true && !!request.kind)
        for (const found of listings.slice(0, Math.min(request.limit ?? 50, 50))) {
          const { candidate, reference, stale } = found
          const token = remember({ query: request.query.trim(), reference, stale })
          matches.push({ candidate, token, stale: stale || !!found.refreshDue })
        }
        return { action: 'matches', grantId, matches, issuers, lookup: status }
      }

      let change: ((rows: SavedAsset[]) => void) | undefined
      let ticker: string | undefined
      let addedId: string | undefined
      if (request.action === 'save') {
        const { entry, token } = request
        const chosen = token && choices.get(token)
        if (token) {
          choices.delete(token)
          if (!chosen || !choiceMatches(chosen, entry)) {
            return { action: 'changed', grantId }
          }
          const latest = await evidence(chosen.reference.figi, chosen.reference.query)
          if (
            !latest ||
            latest.reference.digest !== chosen.reference.digest ||
            latest.stale ||
            latest.refreshDue
          ) {
            return { action: 'changed', grantId }
          }
          ticker = latest.candidate.ticker
        }
        change = (rows) => {
          if (
            chosen &&
            chosen.origin &&
            !rows.some(
              (row) =>
                row.id === chosen.origin &&
                row.reference?.figi === chosen.reference.figi &&
                row.reference.digest === chosen.reference.digest
            )
          ) {
            throw new WithdrawnReference()
          }
          if (request.updateId) {
            const row = rows.find((r) => r.id === request.updateId)
            if (
              !row ||
              row.reference ||
              request.expectedRevision === undefined ||
              !entry.ticker ||
              (row.entry.ticker ?? row.entry.name).trim() !== entry.ticker ||
              row.entry.market !== entry.market ||
              row.entry.currency !== entry.currency ||
              (!entry.market && !entry.currency && chosen)
            ) {
              throw new WithdrawnReference()
            }
            row.entry = entry
            row.reference = chosen ? chosen.reference : undefined
            return
          }
          ticker ??= entry.ticker
          addedId = randomUUID()
          rows.push({ id: addedId, entry, reference: chosen ? chosen.reference : undefined })
        }
      } else if (request.action === 'remove') {
        change = (rows) => {
          const index = rows.findIndex((row) => row.id === request.id)
          if (index === -1) {
            throw new Error('Missing entry')
          }
          rows.splice(index, 1)
        }
      }
      let book
      try {
        book = await accessWatchlist(
          directory,
          grant.scope,
          current,
          requestId,
          change,
          'expectedRevision' in request ? request.expectedRevision : undefined,
          grant.signal
        )
      } catch (error) {
        if (error instanceof WithdrawnReference || error instanceof StaleRevision) {
          return { action: 'changed', grantId }
        }
        throw error
      }
      const receipt: WatchChange = {
        objectRef: { kind: 'watchlist', id: grant.scope },
        revision: book.revision,
        cursor: book.revision,
        requestId: book.requestId ?? requestId
      }
      if (change && current()) {
        publish?.(receipt)
        if (addedId) {
          route.onAdded?.(receipt.requestId, addedId, ticker)
        }
      }
      const entries = await watchEntries(grant.scope, book.rows, (queries) =>
        assetCache().lookupBatch(grant, queries)
      )
      if (!current()) {
        return null
      }
      watched = entries
      const snapshot = quotes()
      if (snapshot) {
        for (const entry of entries) {
          entry.quote = snapshot.quotes[entry.id]
        }
      }
      const quoteVersion = snapshot?.version
      if (request.action === 'reuse' && current()) {
        const choice = choiceForReuse(entries, request)
        if (choice) {
          return {
            action: 'list',
            ...receipt,
            quoteVersion,
            grantId,
            entries,
            reused: {
              id: request.id,
              token: remember({
                ...choice,
                reference: book.rows.find((r) => r.id === request.id)!.reference!
              })
            }
          }
        }
      }
      return { action: 'list', ...receipt, grantId, entries, quoteVersion }
    }
    let tail = Promise.resolve()
    function request(input: unknown, requestId: string = randomUUID()) {
      const parsed = assetCommand.safeParse(input)
      if (!parsed.success || parsed.data.grantId !== grantId || !current()) {
        return Promise.resolve(null)
      }
      const value = parsed.data
      if (value.action === 'close') {
        close()
        return Promise.resolve(null)
      }
      if (pending.size >= 128) {
        return Promise.resolve(null)
      }
      const work =
        value.action === 'search' ? run(value, requestId) : tail.then(() => run(value, requestId))
      const task = work.then(
        (reply) => (current() ? reply : null),
        (): AssetReply | null => (current() ? { action: 'unavailable', grantId } : null)
      )
      if (value.action !== 'search') {
        tail = task.then(() => {})
      }
      pending.add(task)
      void task.then(
        () => pending.delete(task),
        () => pending.delete(task)
      )
      return task
    }
    return { grantId, scope: grant.scope, current, close, request, quotes }
  }

  return {
    connect,
    async close() {
      stopped = true
      for (const session of grants.values()) {
        session.close()
      }
      await Promise.allSettled(pending)
      await cache?.close()
    }
  }
}
