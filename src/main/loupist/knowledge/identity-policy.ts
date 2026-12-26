import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { z } from 'zod'
import type { StorageClient } from '../storage/client'
import { key, requireThat } from '../contract'
import { label, normalize } from '../../../shared/loupist/world-fields'
import {
  issuerFor,
  issuerNames,
  ambiguousName,
  listingAnchor,
  issuerBatch,
  type IssuerLookup
} from '../asset-cache/issuer-lookup'
import type { AuthorResult } from '../world/operation'
import { restricted } from './disclosure'

const revision = lazyZodSchema(() => z.string().regex(/^[a-f0-9]{64}$/))
const anchor = lazyZodSchema(() => z.strictObject({ left: label, right: label }))
const claim = lazyZodSchema(() =>
  z.strictObject({
    left: revision,
    right: revision,
    priorDate: z.iso.date().optional(),
    effectiveDate: z.iso.date().optional()
  })
)
const decision = lazyZodSchema(() =>
  z.object({
    requestId: z.string(),
    at: z.iso.datetime(),
    action: z.enum(['identity.merge', 'identity.split', 'identity.undo', 'claim.supersede']),
    left: label,
    right: label,
    priorDate: z.iso.date().optional(),
    effectiveDate: z.iso.date().optional()
  })
)
type Decision = z.infer<typeof decision>
export type Projection = {
  identityReviews: [string, string, 'merge' | 'split'][]
  claimReviews: [string, string, string | null, string | null][]
}
const pair = (a: string, b: string) => JSON.stringify([normalize(a), normalize(b)].sort())

export function projectDecisions(rows: Decision[], asOf?: string, validAt?: string): Projection {
  const identity = new Map<string, Decision>()
  const claims = new Map<string, Decision>()
  for (const row of rows) {
    if (asOf && Date.parse(row.at) > Date.parse(asOf)) {
      continue
    }
    if (row.action === 'claim.supersede') {
      if (
        row.effectiveDate &&
        Date.parse(row.effectiveDate) > Date.parse(validAt ?? asOf ?? new Date().toISOString())
      ) {
        continue
      }
      claims.set(pair(row.left, row.right), row)
    } else if (row.action === 'identity.undo') {
      identity.delete(pair(row.left, row.right))
    } else {
      identity.set(pair(row.left, row.right), row)
    }
  }
  return {
    identityReviews: [...identity.values()].map((x) => [
      x.left,
      x.right,
      x.action === 'identity.merge' ? 'merge' : 'split'
    ]),
    claimReviews: [...claims.values()].map((x) => [
      x.left,
      x.right,
      x.priorDate ?? null,
      x.effectiveDate ?? null
    ])
  }
}

export function identityPolicy(
  storage: StorageClient,
  scope: string,
  current: () => boolean,
  signal: AbortSignal
) {
  const record = { family: 'research' as const, scope: key('world.identity.policy.v1', scope) }
  async function load() {
    const { version, body } = await storage.read(record, current, signal)
    return { version, rows: body ? decision.array().parse(JSON.parse(body.toString())) : [] }
  }
  return {
    async read(asOf?: string, validAt?: string) {
      return projectDecisions((await load()).rows, asOf, validAt)
    },
    async change(
      action: Decision['action'] | 'identity.list-duplicates',
      requestId: string,
      input: unknown,
      snapshot: AuthorResult,
      desktop: boolean,
      chat: boolean
    ) {
      const visible = snapshot.revisions.filter(
        (r) =>
          r.available &&
          r.current &&
          (desktop ||
            (r.audience === 'public' && !restricted(snapshot.origins?.[r.revisionId])) ||
            (chat && r.audience === 'project'))
      )
      const names = new Set(visible.flatMap((r) => [r.from, r.to]))
      const { version, rows } = await load()
      const reviews = projectDecisions(rows).identityReviews
      const lookup = await issuerBatch(storage, signal, [...names, ...reviewTerms(reviews)])
      requireThat(current() && !signal.aborted, 'denied')
      if (action === 'identity.list-duplicates') {
        const groups = new Map<string, Set<string>>()
        const separated = bindingLinks(reviews, [], lookup).separated
        for (const name of names) {
          if (separated.has(normalize(name))) {
            continue
          }
          const issuer = issuerFor(name, lookup)
          if (!issuer) {
            continue
          }
          const set = groups.get(issuer[0]) ?? new Set<string>()
          set.add(name)
          groups.set(issuer[0], set)
        }
        return {
          version,
          groups: [...groups.values()].filter((g) => g.size > 1).map((g) => [...g]),
          reviews: rows.filter((r) => names.has(r.left) && names.has(r.right))
        }
      }
      const data = action === 'claim.supersede' ? claim.parse(input) : anchor.parse(input)
      const { left, right } = data
      requireThat(normalize(left) !== normalize(right), 'invalid')
      const previous = rows.find((r) => r.requestId === requestId)
      if (previous) {
        requireThat(
          JSON.stringify(previous) ===
            JSON.stringify(decision.parse({ ...data, action, requestId, at: previous.at })),
          'conflict'
        )
        return { status: 'committed', requestId, version }
      }
      if (action === 'claim.supersede') {
        const a = visible.find((r) => r.revisionId === left),
          b = visible.find((r) => r.revisionId === right)
        requireThat(
          !snapshot.structuredRevisions?.includes(left) &&
            !snapshot.structuredRevisions?.includes(right),
          'invalid'
        )
        requireThat(
          a &&
            b &&
            (normalize(a.from) === normalize(b.from) ||
              (!!issuerFor(a.from, lookup) &&
                issuerFor(a.from, lookup)?.[0] === issuerFor(b.from, lookup)?.[0])) &&
            normalize(a.relation) === normalize(b.relation) &&
            a.to !== b.to,
          'invalid'
        )
      } else {
        requireThat(names.has(left) && names.has(right), 'stale')
        if (action === 'identity.undo') {
          requireThat(
            reviews.some(([l, r]) => pair(l, r) === pair(left, right)),
            'stale'
          )
        }
        if (action === 'identity.merge') {
          requireThat(!ambiguousName(left) && !ambiguousName(right), 'conflict')
          requireThat(
            !snapshot.structuredRevisions?.some((id) =>
              visible.some((r) => r.revisionId === id && (r.from === left || r.from === right))
            ),
            'conflict'
          )
          const joined = new Set([normalize(left), normalize(right)])
          for (let size = 0; size !== joined.size;) {
            size = joined.size
            for (const [l, r, op] of reviews) {
              if (op === 'merge' && (joined.has(normalize(l)) || joined.has(normalize(r)))) {
                joined.add(normalize(l))
                joined.add(normalize(r))
              }
            }
          }
          requireThat(
            new Set([...joined].map((name) => issuerFor(name, lookup)?.[0]).filter(Boolean)).size <=
              1 &&
              new Set([...joined].map(listingAnchor).filter(Boolean)).size <= 1 &&
              !reviews.some(
                ([l, r, op]) =>
                  op === 'split' && joined.has(normalize(l)) && joined.has(normalize(r))
              ),
            'conflict'
          )
        }
      }
      rows.push(decision.parse({ ...data, requestId, at: new Date().toISOString(), action }))
      const saved = await storage.write(
        record,
        version,
        Buffer.from(JSON.stringify(rows)),
        current,
        { signal }
      )
      return { status: 'committed', requestId, version: saved.version }
    }
  }
}

const reviewTerms = (reviews: Projection['identityReviews']) => reviews.flatMap(([l, r]) => [l, r])
export async function readBindingLinks(
  storage: StorageClient,
  signal: AbortSignal,
  reviews: Projection['identityReviews'],
  hints: string[][]
) {
  const lookup = await issuerBatch(storage, signal, reviewTerms(reviews))
  return bindingLinks(reviews, hints, lookup)
}

export function bindingLinks(
  reviews: Projection['identityReviews'],
  hints: string[][] = [],
  lookup?: IssuerLookup
) {
  const separated = new Set<string>()
  const vetoes = new Map<string, Set<string>>()
  const groups = new Map<string, Set<string>>()
  for (const [a, b, op] of reviews) {
    if (op !== 'split') {
      continue
    }
    const [l, r] = [normalize(a), normalize(b)].sort()
    const left = issuerFor(l, lookup)
    if (left && left[0] === issuerFor(r, lookup)?.[0]) {
      separated.add(r)
    }
    for (const [first, second] of [
      [l, r],
      [r, l]
    ]) {
      const denied = vetoes.get(first) ?? new Set<string>()
      denied.add(second)
      vetoes.set(first, denied)
    }
  }
  function join(names: string[]) {
    const members = new Set<string>()
    for (const name of names) {
      const term = normalize(name.trim())
      if (ambiguousName(term)) {
        continue
      }
      members.add(term)
      for (const other of groups.get(term) ?? []) {
        members.add(other)
      }
    }
    for (const term of members) {
      for (const other of vetoes.get(term) ?? []) {
        if (members.has(other)) {
          return
        }
      }
    }
    for (const term of members) {
      groups.set(term, members)
    }
  }
  for (const [l, r, op] of reviews) {
    if (op === 'merge') {
      join([l, r])
    }
  }
  for (const [l, r, op] of reviews) {
    if (op === 'merge') {
      for (const term of [normalize(l), normalize(r)]) {
        if (!separated.has(term) && !listingAnchor(term)) {
          for (const name of issuerNames(term, lookup)) {
            if (!separated.has(normalize(name)) && !listingAnchor(name)) {
              join([term, name])
            }
          }
        }
      }
    }
  }
  for (const names of hints) {
    join(names)
  }
  return { separated, groups, vetoes }
}
