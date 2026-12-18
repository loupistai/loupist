import { createHash } from 'node:crypto'
import { z } from 'zod'
import { citationSnapshot, pageDraft, pageId } from '../../shared/loupist/lens-page'
import { omitUserSections } from '../../shared/loupist/lens-sections'
import { publicSourceUrl } from '../../shared/loupist/public-source-url'
import { mentionsEndpoints } from '../../shared/loupist/world-fields'
import { validateWorldProposal } from '../../shared/loupist/world-relationship'
import { formatInputIssue } from '../../shared/loupist/input-issue'
import { identityFields, validateLensInput } from '../../shared/loupist/lens-request'
import { KnowledgeParams, LensParams } from '../../shared/rpc-contract/loupist-params'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { WORLD_LABEL_BYTES } from '../../shared/world-editor'
import { RuntimeClientError } from '../runtime/connection/types'

const record = lazyZodSchema(() => {
  const citation = citationSnapshot.shape
  return z.strictObject({
    title: citation.title,
    url: publicSourceUrl.optional(),
    publishedAt: citation.publishedAt,
    sourceType: citation.sourceType.exclude(['wiki', 'method']).default('report'),
    publisher: citation.publisher,
    quotes: z.array(citation.quote).min(1).max(128),
    lens: z
      .strictObject({
        id: pageId.refine((s) => !s.startsWith('method/') && !s.startsWith('thesis/migrated-')),
        title: pageDraft.shape.title,
        revision: z.int().nonnegative(),
        ...identityFields.shape,
        heading: z
          .string()
          .trim()
          .min(1)
          .max(256)
          .refine((s) => s.isWellFormed() && !/\p{Cc}/u.test(s)),
        claims: z
          .array(
            z.strictObject({
              text: pageDraft.shape.body.refine((s) => !!s.trim() && !/[\r\n]|\[\^/.test(s)),
              quotes: z.array(z.int().positive()).min(1).max(128)
            })
          )
          .min(1)
          .max(128)
      })
      .optional(),
    world: z.array(z.unknown()).max(128).default([])
  })
})

const worldEdge = lazyZodSchema(() =>
  z.strictObject({
    from: z.string(),
    relation: z.string(),
    to: z.string(),
    quote: z.int()
  })
)

function digest(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

// Preserve the v0.3.3 edit fingerprint on retries of literal two-party saves.
function shortTitle(title: string, limit: number) {
  let result = ''
  for (const char of title) {
    if (Buffer.byteLength(result + char) > limit) {
      break
    }
    result += char
  }
  return result.trimEnd()
}

function invalid(message: string, details?: object): never {
  throw new RuntimeClientError('invalid_argument', message, { ...details, writes: 0 })
}

function prepare(selector: string, requestId: string, input: string) {
  const { lens, world, quotes, ...metadata } = record.parse(JSON.parse(input))
  if (!lens && !world.length) {
    invalid('Include a Lens page or at least one World relationship.')
  }
  const base = LensParams.pick({ selector: true, requestId: true }).parse({ selector, requestId })
  const proposals = world.map((value, index) => {
    const context = {
      edge: index + 1,
      ...(lens && { lens: 'skipped' }),
      world: 'rejected'
    }
    let fact
    try {
      const { quote, ...edge } = worldEdge.parse(value)
      const text = quotes[quote - 1]
      if (text === undefined) {
        const path = `world.${index}.quote`
        invalid(`${path}: Select a quote from 1 to ${quotes.length}.`, {
          ...context,
          quote,
          path,
          reason: 'invalid_quote',
          expected: `1–${quotes.length}`
        })
      }
      const literal = mentionsEndpoints(text, edge)
      const legacy = literal && Object.values(edge).every((v) => Buffer.byteLength(v) <= 96)
      fact = {
        ...edge,
        title: shortTitle(metadata.title, legacy ? 96 : WORLD_LABEL_BYTES),
        url: metadata.url,
        ...(!literal && metadata.publisher && { publisher: metadata.publisher }),
        source: text,
        start: 0,
        end: text.length
      }
      validateWorldProposal(fact)
    } catch (error) {
      if (!(error instanceof z.ZodError)) {
        throw error
      }
      const { message, details } = formatInputIssue(error)
      const quote =
        value && typeof value === 'object' && 'quote' in value && typeof value.quote === 'number'
          ? value.quote
          : undefined
      const prefix = `world.${index}.`
      invalid(`${quote ? `Quote ${quote}, ` : ''}${prefix}${message}`, {
        ...context,
        quote,
        ...details,
        path: prefix + details.path
      })
    }
    return KnowledgeParams.parse({
      selector,
      requestId: digest('world', requestId, index),
      action: 'world',
      verb: 'propose',
      input: JSON.stringify(fact)
    })
  })
  if (!lens) {
    return { proposals }
  }
  const { id, title, revision, heading, claims, ...identity } = lens
  const references = claims.map(({ text, quotes: indices }, claim) => {
    const passages = indices.map((index) => quotes[index - 1])
    const invalidAt = passages.findIndex((passage) => !passage)
    if (invalidAt !== -1) {
      const path = `lens.claims.${claim}.quotes.${invalidAt}`
      invalid(`${path}: Select a quote from 1 to ${quotes.length}.`, {
        path,
        quote: indices[invalidAt],
        reason: 'invalid_quote'
      })
    }
    return { text, passages: [...new Set(passages)] }
  })
  const citations = new Map(
    references
      .flatMap(({ passages }) => passages)
      .map(
        (quote) => [quote, { ...metadata, id: `q-${digest(id, metadata, quote)}`, quote }] as const
      )
  )
  const markdown = references
    .map(
      ({ text, passages }) =>
        text.trim() + passages.map((quote) => `[^${citations.get(quote)!.id}]`).join('')
    )
    .join('\n\n')
  const body = pageDraft.shape.body.parse(`## ${heading}\n${markdown}`)
  if (omitUserSections(body) !== body || heading.includes('[^')) {
    invalid('Use an editable heading and plain claims. Loupist adds the citations.')
  }
  const evidence = [...citations.values()]
  const page = LensParams.parse({
    ...base,
    lens:
      revision === 0
        ? {
            action: 'page.create',
            input: { id, kind: id.split('/')[0], title, body, ...identity, citations: evidence }
          }
        : {
            action: 'page.patch',
            id,
            expectedRevision: revision,
            input: {
              sections: [{ op: 'append', heading, markdown }],
              ...(Object.keys(identity).length && { addIdentity: identity }),
              citations: evidence,
              summary: heading
            }
          }
  })
  validateLensInput(page.lens)
  return {
    proposals,
    page,
    citationIds: id.startsWith('thesis/') ? evidence.map((item) => item.id) : undefined
  }
}

export function prepareResearch(selector: string, requestId: string, input: string) {
  try {
    return prepare(selector, requestId, input)
  } catch (error) {
    if (error instanceof RuntimeClientError) {
      throw error
    }
    const { message, details } = formatInputIssue(error)
    invalid(message, details)
  }
}
