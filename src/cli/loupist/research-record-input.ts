import { createHash } from 'node:crypto'
import { z } from 'zod'
import { citationSnapshot, pageDraft, pageId } from '../../shared/loupist/lens-page'
import { isReservedLensId } from '../../shared/loupist/lens-id'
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
import { figureInput, prepareFigures, validateWorldUrlPreflight } from './research-record-figures'

const record = lazyZodSchema(() => {
  const citation = citationSnapshot.shape
  const headingSchema = z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine((s) => s.isWellFormed() && !/\p{Cc}/u.test(s))
  return z.strictObject({
    title: citation.title,
    url: publicSourceUrl.optional(),
    publishedAt: citation.publishedAt,
    sourceType: citation.sourceType.exclude(['wiki', 'method']).default('report'),
    publisher: citation.publisher,
    quotes: z.array(citation.quote).max(128).default([]),
    lens: z
      .strictObject({
        id: pageId.refine((s) => !s.startsWith('method/') && !isReservedLensId(s)),
        title: pageDraft.shape.title,
        revision: z.int().nonnegative(),
        ...identityFields.shape,
        op: z.enum(['append', 'replace']).optional(),
        summary: z.string().trim().max(2048).optional(),
        heading: headingSchema.optional(),
        claims: z
          .array(
            z.strictObject({
              text: pageDraft.shape.body.refine((s) => !!s.trim() && !/\[\^/.test(s)),
              quotes: z.array(z.int().positive()).min(1).max(128)
            })
          )
          .min(1)
          .max(128)
          .optional(),
        markdown: pageDraft.shape.body.refine((s) => !!s.trim()).optional()
      })
      .refine((value) => (value.claims !== undefined) !== (value.markdown !== undefined), {
        message: 'Provide either lens.claims or lens.markdown.'
      })
      .refine(
        (value) => value.heading !== undefined || (value.revision === 0 && !!value.markdown),
        {
          path: ['heading'],
          message: 'Provide lens.heading.'
        }
      )
      .optional(),
    world: z.array(z.unknown()).max(128).default([]),
    figures: z.array(figureInput).max(128).default([])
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
  const { lens, world, figures, quotes, ...metadata } = record.parse(JSON.parse(input))
  if (!lens && !world.length && !figures.length) {
    invalid('Include a Lens page, at least one World relationship, or at least one figure.')
  }
  if ((lens || world.length) && !quotes.length) {
    invalid('Provide at least one verbatim passage in quotes.')
  }
  if (figures.length || world.length) {
    validateWorldUrlPreflight(metadata.url)
  }
  const base = LensParams.pick({ selector: true, requestId: true }).parse({ selector, requestId })
  const ingestRequest = prepareFigures(selector, requestId, figures, quotes, metadata)
  const worldQuotes: string[] = []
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
      worldQuotes.push(text)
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
    return { proposals, ingestRequest }
  }
  const {
    id,
    title,
    revision,
    heading,
    claims,
    markdown: rawMarkdown,
    op,
    summary,
    ...identity
  } = lens
  const citations = new Map<string, { id: string; quote: string } & typeof metadata>()
  const cite = (passage: string) => {
    let entry = citations.get(passage)
    if (!entry) {
      entry = { ...metadata, id: `q-${digest(id, metadata, passage)}`, quote: passage }
      citations.set(passage, entry)
    }
    return entry.id
  }
  let markdown: string
  if (claims) {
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
    markdown = references
      .map(
        ({ text, passages }) => text.trim() + passages.map((quote) => `[^${cite(quote)}]`).join('')
      )
      .join('\n\n')
  } else {
    if (rawMarkdown === undefined) {
      invalid('Provide lens.markdown.')
    }
    markdown = rawMarkdown.trim().replace(/\[\^([^\]\r\n]+)\]/g, (_match, ref: string) => {
      if (/^\d+$/.test(ref)) {
        const index = Number(ref)
        const passage = index >= 1 ? quotes[index - 1] : undefined
        if (!passage) {
          invalid(`lens.markdown: Select a quote from 1 to ${quotes.length} (got [^${ref}]).`, {
            path: 'lens.markdown',
            quote: index,
            reason: 'invalid_quote'
          })
        }
        return `[^${cite(passage)}]`
      }
      if (revision > 0 && /^[a-zA-Z0-9_-]{1,96}$/.test(ref)) {
        return `[^${ref}]`
      }
      invalid(`lens.markdown: Use 1-based numeric quote references like [^1] (got [^${ref}]).`, {
        path: 'lens.markdown',
        reason: 'invalid_quote'
      })
    })
    if (citations.size === 0 && quotes.length > 0 && revision === 0) {
      invalid('lens.markdown: Cite at least one quote using [^1]..[^N].', {
        path: 'lens.markdown',
        reason: 'missing_citation'
      })
    }
  }
  const body = pageDraft.shape.body.parse(
    revision === 0 && !heading ? markdown : `## ${heading}\n${markdown}`
  )
  if (omitUserSections(body) !== body || heading?.includes('[^')) {
    invalid('Use an editable heading and non-protected content. Loupist adds the citations.')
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
              sections: [{ op: op ?? 'append', heading, markdown }],
              ...(Object.keys(identity).length && { addIdentity: identity }),
              citations: evidence,
              summary: summary ?? heading
            }
          }
  })
  validateLensInput(page.lens)
  return {
    proposals,
    ingestRequest,
    page,
    citationIds: evidence.map((item) => item.id),
    sharedEvidence: {
      world: worldQuotes.map((text) => citations.has(text)),
      figures: figures.some(({ quote }) => quote !== undefined && citations.has(quotes[quote - 1]))
    }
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
