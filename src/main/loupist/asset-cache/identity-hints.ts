import type { StorageClient } from '../storage/client'
import { AssetCache, type AssetLookup, type MappingQuery, type NormalizedQuery } from './index'
import { validFigi, validIsin } from '../../../shared/loupist/security-identifiers'
import { readSessionKnowledgePolicy } from '../context/chat-knowledge-settings'
import type { LocalHint } from './store'
import { expandPublicQueries, listingQuery, openFigiPost } from './public-lookup'
import { operatingMic, verifiedMic } from '../../../shared/loupist/venues'
import { normalizeAssetQuery } from './openfigi'
import { ambiguousName, issuerFor, issuerBatch, type IssuerLookup } from './issuer-lookup'

type Subject = {
  figi?: string
  isin?: string
  venue?: string
  ticker?: string
  instrument?: string
  network?: string
  figiLevel?: string
}
export function publicMapping(c: Subject): MappingQuery | undefined {
  if (
    c.network ||
    c.ticker === 'SOL' ||
    (c.instrument && c.instrument !== 'equity') ||
    (c.figiLevel && c.figiLevel !== 'trading_venue')
  ) {
    return
  }
  if (c.figi && validFigi(c.figi)) {
    return { kind: 'figi', value: c.figi }
  }
  if (c.isin && validIsin(c.isin)) {
    if (c.venue) {
      const query = listingQuery({ query: c.isin, kind: 'isin', market: c.venue })
      return query?.micCode ? { ...query, kind: 'isin', marketSector: 'Equity' } : undefined
    }
    return { kind: 'isin', value: c.isin, marketSector: 'Equity' }
  }
  if (!c.ticker || !c.venue || !/^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(c.ticker)) {
    return
  }
  const query = listingQuery({ query: c.ticker, kind: 'ticker', market: c.venue })
  return query?.micCode ? { ...query, kind: 'ticker' } : undefined
}
type Host = {
  workspace: string
  scope: string
  storage: StorageClient
  signal: AbortSignal
  current: () => boolean
  notify: () => void
}
const hosts = new Map<string, Host>()
export function registerHintHost(host: Host) {
  hosts.set(host.workspace, host)
  host.signal.addEventListener(
    'abort',
    () => {
      if (hosts.get(host.workspace) === host) {
        hosts.delete(host.workspace)
      }
    },
    { once: true }
  )
}

const warn = () => console.warn('[Loupist] Local issuer hints unavailable')
export async function rememberPublic(
  workspace: string,
  items: LocalHint[],
  allowed: () => boolean = () => true,
  session?: string
) {
  const host = hosts.get(workspace)
  if (!host || !host.current() || !allowed()) {
    return
  }
  try {
    const rows = items.filter(
      (h) =>
        h.name?.trim() &&
        h.name.length <= 160 &&
        /^[A-Z0-9.-]{1,16}$/.test(h.ticker) &&
        /^[A-Z0-9]{4}$/.test(h.mic)
    )
    if (
      !rows.length ||
      !(await readSessionKnowledgePolicy(workspace, session, false)).enabled ||
      !host.current() ||
      !allowed()
    ) {
      return
    }
    await host.storage.assets(
      { op: 'hints', scope: host.scope, items: rows.slice(0, 256) },
      host.signal
    )
    if (host.current()) {
      host.notify()
    }
  } catch {
    if (host.current()) {
      warn()
    }
  }
}
export function selectHint(
  query: MappingQuery,
  entries: readonly { sub: NormalizedQuery; result: AssetLookup }[]
): LocalHint | undefined {
  const seen = new Set<string>()
  const uniqueListings = new Set<string>()
  let picked: LocalHint | undefined
  for (const { sub, result } of entries) {
    if (result.status !== 'candidates' || result.evidence.partial || result.evidence.stale) {
      continue
    }
    for (const c of result.evidence.candidates) {
      if (!c.name || !c.ticker || c.marketSector !== 'Equity') {
        continue
      }
      const rawMic = verifiedMic(c, sub.micCode)
      if (!rawMic || (sub.micCode && rawMic !== sub.micCode)) {
        continue
      }
      const mic = operatingMic(rawMic)
      if (!mic) {
        continue
      }
      const figiKey = `${mic}:${c.ticker}:${c.figi}`
      if (seen.has(figiKey)) {
        continue
      }
      seen.add(figiKey)
      uniqueListings.add(`${mic}:${c.ticker}`)
      picked = {
        name: c.name,
        ticker: c.ticker,
        mic,
        source: 'openfigi',
        figi: c.figi,
        isin: query.kind === 'isin' ? query.value : undefined
      }
    }
  }
  return uniqueListings.size === 1 && seen.size === 1 ? picked : undefined
}
export async function lookupPublic(workspace: string, claims: Subject[]) {
  const host = hosts.get(workspace)
  if (!host?.current()) {
    return
  }
  const queries = claims
    .map(publicMapping)
    .filter((q) => q !== undefined)
    .slice(0, 10)
  if (!queries.length) {
    return
  }
  const expanded = queries.flatMap((q, idx) =>
    expandPublicQueries({ ...normalizeAssetQuery(q), kind: q.kind }).map((sub) => ({
      idx,
      q,
      sub
    }))
  )
  const signal = AbortSignal.any([host.signal, AbortSignal.timeout(4000)])
  const grant = { scope: host.scope, signal }
  const cache = new AssetCache({
    sharedBudget: true,
    worker: { request: (input, live) => host.storage.assets(input, live), async close() {} },
    authorize: (g, q, action) =>
      host.current() &&
      g === grant &&
      q.kind !== 'english-name' &&
      (action === 'public' || action === 'local'),
    transport: async (req, live) => {
      if (
        !host.current() ||
        !(await readSessionKnowledgePolicy(workspace, undefined, false)).enabled
      ) {
        throw new Error('Revoked')
      }
      return openFigiPost(req, live)
    }
  })
  try {
    if (!(await readSessionKnowledgePolicy(workspace, undefined, false)).enabled) {
      return
    }
    const answers: AssetLookup[] = []
    for (let i = 0; i < expanded.length; i += 10) {
      const chunk = expanded.slice(i, i + 10).map((item) => item.sub)
      answers.push(...(await cache.map(grant, chunk, 'public')))
    }
    const hints = queries.flatMap((q, idx): LocalHint[] => {
      const group = expanded.flatMap((item, j) =>
        item.idx === idx ? [{ sub: item.sub, result: answers[j] }] : []
      )
      const hint = selectHint(q, group)
      return hint ? [hint] : []
    })
    await rememberPublic(workspace, hints, () => !signal.aborted)
  } catch {
    if (!signal.aborted) {
      warn()
    }
  } finally {
    await cache.close()
  }
}
export async function activeHints(storage: StorageClient, scope: string, signal: AbortSignal) {
  try {
    const hints = (await storage.assets({ op: 'hints', scope }, signal)).hints ?? []
    const lookup = await issuerBatch(
      storage,
      signal,
      hints.flatMap((h) => [h.name, `${h.mic}:${h.ticker}`])
    )
    return aliasHints(hints, lookup)
  } catch {
    signal.throwIfAborted()
    warn()
    return []
  }
}
export function aliasHints(rows: LocalHint[], lookup?: IssuerLookup) {
  const byListing = new Map<string, Set<string>>()
  const names = new Map<string, Set<string>>()
  const keys = new Map<string, string>()
  const conflicts = new Set<string>()
  for (const row of rows) {
    const id = `${row.mic}:${row.ticker}`
    for (const field of ['figi', 'isin'] as const) {
      const value = row[field]
      if (!value) {
        continue
      }
      const key = `${id}:${field}`
      if (keys.has(key) && keys.get(key) !== value) {
        conflicts.add(id)
      }
      keys.set(key, value)
    }
    const group = byListing.get(id) ?? new Set<string>()
    const security = issuerFor(id, lookup)
    const display = issuerFor(row.name, lookup)
    if (security && display && security[0] !== display[0]) {
      continue
    }
    const unique = !security || security[3].length === 1
    for (const value of [
      id,
      unique ? row.name : undefined,
      unique && row.ticker.length >= 4 ? row.ticker : undefined,
      row.figi,
      row.isin
    ]) {
      if (value && ambiguousName(value)) {
        continue
      }
      if (!value) {
        continue
      }
      group.add(value)
      const term = value.normalize('NFKC').toLowerCase().trim()
      const listings = names.get(term) ?? new Set<string>()
      listings.add(id)
      names.set(term, listings)
    }
    byListing.set(id, group)
  }
  return [...byListing]
    .filter(([id]) => !conflicts.has(id))
    .map(([, group]) =>
      [...group].filter((n) => names.get(n.normalize('NFKC').toLowerCase().trim())?.size === 1)
    )
    .filter((group) => group.length > 1 && group.length <= 32)
}
