import { parse as parseDomain } from 'tldts'
import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { WORLD_LABEL_BYTES, WORLD_SOURCE_BYTES, type WorldFact } from '../world-editor'
import { worldSourceUrl } from './public-source-url'

const encoder = new TextEncoder()

function boundedText(maxBytes: number) {
  return z.string().superRefine((value, ctx) => {
    const actualBytes = encoder.encode(value).length
    if (actualBytes > maxBytes) {
      ctx.addIssue({
        code: 'custom',
        message: `This field uses ${actualBytes} UTF-8 bytes. The limit is ${maxBytes}.`,
        params: { reason: 'too_many_bytes', actualBytes, maxBytes }
      })
    }
  })
}

export const label = lazyZodSchema(() =>
  boundedText(WORLD_LABEL_BYTES).refine(
    (value) =>
      !!value &&
      value === value.trim() &&
      value.isWellFormed() &&
      !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value),
    {
      error: 'Use one trimmed, nonempty line without control characters.',
      params: { reason: 'invalid_label' }
    }
  )
)
export const labels = lazyZodSchema(() =>
  z.strictObject({ from: label, relation: label, to: label })
)
function sourceText(limit: number) {
  return boundedText(limit).refine(
    (value) => value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value.replace(/[\r\n\t]/g, '')),
    {
      error: 'Use well-formed text without control characters.',
      params: { reason: 'invalid_source' }
    }
  )
}
export const source = lazyZodSchema(() => sourceText(WORLD_SOURCE_BYTES))
export const article = lazyZodSchema(() => sourceText(512 * 1024).refine((value) => !!value.trim()))

export function exactPassage({
  source: text,
  start,
  end
}: {
  source: string
  start: number
  end: number
}) {
  const selected = text.slice(start, end)
  return (
    start >= 0 && start < end && end <= text.length && !!selected.trim() && selected.isWellFormed()
  )
}

export const passageIssue = {
  error: 'Select a nonempty original passage using UTF-16 offsets (end exclusive).',
  path: ['start'],
  params: { reason: 'invalid_selection' }
}

export const worldFact = lazyZodSchema(() =>
  z
    .strictObject({
      source,
      start: z.int().nonnegative(),
      end: z.int().positive(),
      title: label,
      url: worldSourceUrl.optional(),
      publisher: label.optional(),
      ...labels.shape
    })
    .refine(exactPassage, passageIssue)
)

export function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
}

export function mentionIndex(text: string, name: string) {
  if (!name) {
    return -1
  }
  const word = /[\p{Script=Latin}0-9]/u
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    if (word.test(name[0]) && word.test(text[at - 1] ?? '')) {
      continue
    }
    if (word.test(name.at(-1) ?? '') && word.test(text[at + name.length] ?? '')) {
      continue
    }
    return at
  }
  return -1
}

export function mentions(text: string, name: string) {
  return mentionIndex(text, name) >= 0
}

export type Relationship = Pick<WorldFact, 'from' | 'relation' | 'to'>
type Attribution = Partial<Pick<WorldFact, 'publisher' | 'title' | 'url'>>

const aggregators = new Set([
  'reuters.com',
  'bloomberg.com',
  'sec.gov',
  'github.com',
  'medium.com',
  'substack.com',
  'x.com',
  'twitter.com',
  'linkedin.com',
  'youtube.com',
  'facebook.com',
  'yahoo.com'
])

function attributedTo(name: string, { publisher, title, url }: Attribution) {
  if ([publisher, title].some((text) => text && mentions(normalize(text), name))) {
    return true
  }
  if (!url || !worldSourceUrl.safeParse(url).success) {
    return false
  }
  const { domain, domainWithoutSuffix, isIcann, isPrivate } = parseDomain(new URL(url).hostname, {
    allowPrivateDomains: true
  })
  return (
    !!domain &&
    !!isIcann &&
    !isPrivate &&
    !aggregators.has(domain) &&
    (name === domainWithoutSuffix || name === domain)
  )
}

function firstPerson(text: string) {
  return (
    /(?<![\p{L}\p{N}_])(?:we|ours?)(?![\p{L}\p{N}_])/iu.test(text) ||
    /(?<![\p{L}\p{N}_])[Uu]s(?![\p{L}\p{N}_])/u.test(text) ||
    /(?<![\p{L}\p{N}])(?:당사|동사|저희)(?:에서|으로|와|과|로|은|는|에|의|가|이|을|를|도|만|께서|에게|부터|까지)?(?![\p{L}\p{N}])|当社|弊社|本公司/u.test(
      text
    )
  )
}

export function missingEndpoint(selected: string, labels: Relationship, context: Attribution = {}) {
  const passage = normalize(selected)
  const from = normalize(labels.from)
  const to = normalize(labels.to)
  const left = mentions(passage, from)
  const right = mentions(passage, to)
  // Keep the original literal matcher so retries can reach existing receipts.
  if (left && right) {
    return
  }
  const missing = left ? 'to' : 'from'
  if (
    (left || right) &&
    firstPerson(selected.normalize('NFKC')) &&
    attributedTo(missing === 'from' ? from : to, context)
  ) {
    return
  }
  return missing
}

export function mentionsEndpoints(selected: string, labels: Relationship, context?: Attribution) {
  return !missingEndpoint(selected, labels, context)
}
