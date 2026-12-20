import metrics from '../../../crates/loupist-knowledge/data/financial_metrics.v1.json'
import issuers from '../../../crates/loupist-knowledge/data/global_issuers.v1.json'
import units from '../../../crates/loupist-knowledge/data/number_scales_units.v1.json'
import terms from '../../../crates/loupist-knowledge/data/world_literals.v1.json'
import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { missingEndpoint, normalize, worldFact, type Relationship } from './world-fields'
import type { WorldFact } from '../world-editor'

const numericTickers = new Set(
  issuers.flatMap((i) => i.listings.map((l) => l.ticker)).filter((s) => /^\d+$/.test(s))
)
const words = new Set(
  [
    ...Object.values(terms),
    ...Object.values(units.scales).flatMap((scales) => Object.keys(scales)),
    ...Object.values(units.units).flat()
  ].flatMap((s) => s.split(/[^\p{Alphabetic}]+/u))
)
const metricNames = new Set(
  Object.values(metrics)
    .flat()
    .map((s) => subjectWords(normalize(s)))
)

function subjectWords(name: string) {
  // East Asian magnitudes join the unit without a space, e.g. 조원, 億円 or 万股.
  return name
    .split(/[^\p{Alphabetic}]+/u)
    .map((part) => part.replace(/^[백천만억조佰仟百千万萬亿億兆]+/u, ''))
    .filter((word) => word && !words.has(word) && !name.includes(`${word}$`))
    .join(' ')
}

function entity(name: string) {
  if (!/\p{N}/u.test(name)) {
    return /\p{L}/u.test(name)
  }
  if (
    name === '3m' ||
    /^[bkm]\d+x?$/.test(name) ||
    /^0\d{3,5}$/.test(name) ||
    numericTickers.has(name)
  ) {
    return true
  }
  const subject = subjectWords(name)
  return !!subject && !metricNames.has(subject)
}

function invalid(
  field: keyof Relationship,
  reason: string,
  message: string,
  expected?: string
): never {
  throw new z.ZodError([
    {
      code: 'custom',
      path: [field],
      message,
      params: { reason, ...(expected && { expected, missingParty: expected }) }
    }
  ])
}

export function validateWorldFact(fact: WorldFact, { requireMentions = true } = {}) {
  const from = normalize(fact.from)
  const to = normalize(fact.to)
  const relation = normalize(fact.relation)
  if (from === to) {
    invalid('to', 'identical_endpoints', 'Use two distinct subjects.')
  }
  for (const side of ['from', 'to'] as const) {
    if (!entity(side === 'from' ? from : to)) {
      invalid(side, 'invalid_entity', 'Use a named subject instead of a measurement.')
    }
  }
  if (!/\p{L}/u.test(relation) || !entity(relation)) {
    invalid('relation', 'invalid_relationship', 'Use a directed relationship.')
  }
  if (requireMentions) {
    const missing = missingEndpoint(fact.source.slice(fact.start, fact.end), fact, fact)
    if (missing) {
      invalid(
        missing,
        'missing_endpoint',
        `The passage does not name "${fact[missing]}".`,
        fact[missing]
      )
    }
  }
}

const proposal = lazyZodSchema(() =>
  worldFact.safeExtend({
    previousRevisionId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
  })
)

export function validateWorldProposal(input: unknown) {
  const fact = proposal.parse(input)
  validateWorldFact(fact)
  return fact
}
