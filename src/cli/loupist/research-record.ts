import { createHash } from 'node:crypto'
import { z } from 'zod'
import { citationSnapshot, pageDraft, pageId } from '../../shared/loupist/lens-page'
import { omitUserSections } from '../../shared/loupist/lens-sections'
import { publicSourceUrl, worldSourceUrl } from '../../shared/loupist/public-source-url'
import {
  label,
  labels,
  source,
  mentionsEndpoints,
  normalize
} from '../../shared/loupist/world-fields'
import {
  CHAT_KNOWLEDGE_DISABLED_ERROR,
  KnowledgeParams,
  LensParams
} from '../../shared/rpc-contract/loupist-params'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { WORLD_LABEL_BYTES } from '../../shared/world-editor'
import type { HandlerContext } from '../dispatch/dispatch'
import { hasNoEffects, isRequestUnsent } from '../runtime/connection/client-error-recovery'
import { RuntimeClientError, RuntimeRpcFailureError } from '../runtime/connection/types'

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
    world: z
      .array(labels.extend({ quote: z.int().positive() }))
      .max(128)
      .default([])
  })
})

function digest(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

function shortTitle(title: string) {
  let result = ''
  for (const char of title) {
    if (Buffer.byteLength(result + char) > WORLD_LABEL_BYTES) {
      break
    }
    result += char
  }
  return label.parse(result.trimEnd())
}

function invalid(message: string): never {
  throw new RuntimeClientError('invalid_argument', message)
}

function prepare(selector: string, requestId: string, input: string) {
  const { lens, world, quotes, ...metadata } = record.parse(JSON.parse(input))
  if (!lens && !world.length) {
    invalid('Include a Lens page or at least one World relationship.')
  }
  const base = LensParams.pick({ selector: true, requestId: true }).parse({ selector, requestId })
  const proposals = world.map(({ quote, ...edge }, index) => {
    const text = quotes[quote - 1]
    if (
      !source.safeParse(text).success ||
      normalize(edge.from) === normalize(edge.to) ||
      !mentionsEndpoints(text, edge)
    ) {
      invalid(
        `Check World relationship ${index + 1}. Use a 1-based quote of at most 1,024 UTF-8 bytes that names both subjects.`
      )
    }
    const fact = {
      ...edge,
      title: shortTitle(metadata.title),
      url: worldSourceUrl.optional().parse(metadata.url),
      source: text,
      start: 0,
      end: text.length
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
  const { id, title, revision, heading } = lens
  const references = lens.claims.map(({ text, quotes: indices }) => {
    const passages = indices.map((index) => quotes[index - 1])
    if (passages.some((passage) => !passage)) {
      invalid('Use 1-based quote numbers in each Lens claim.')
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
            input: { id, kind: id.split('/')[0], title, body, citations: evidence }
          }
        : {
            action: 'page.patch',
            id,
            expectedRevision: revision,
            input: {
              sections: [{ op: 'append', heading, markdown }],
              citations: evidence,
              summary: heading
            }
          }
  })
  return {
    proposals,
    page,
    citationIds: id.startsWith('thesis/') ? evidence.map((item) => item.id) : undefined
  }
}

type Receipt = { status: string; error?: string }

const independentFailures = new Set([
  'conflict',
  'stale',
  'invalid_relationship',
  'invalid_citation',
  'missing',
  'lens_revision_conflict',
  'user_owned_section_protected',
  'wiki_is_not_primary_evidence',
  'section_not_unique',
  'lens_file_changed'
])

const preflightFailures = new Set([
  'invalid_argument',
  'method_not_found',
  'forbidden',
  'unauthorized',
  'request_too_large',
  'runtime_busy',
  'runtime_access_denied',
  'session_caller_missing',
  'selector_not_found',
  'selector_ambiguous'
])

const writeRefusals = new Set([
  CHAT_KNOWLEDGE_DISABLED_ERROR,
  'disabled',
  'missing-binary',
  'setup-required',
  'unsupported_host',
  'too_many_pending',
  'frame_too_large',
  'invalid_lens_request',
  'invalid_proposal',
  'invalid_request',
  'user_instruction_required'
])

// A generic RPC failure can also arrive after the storage worker committed.
function refusal(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return
  }
  if (error instanceof RuntimeClientError) {
    if (isRequestUnsent(error) || hasNoEffects(error.data) || preflightFailures.has(error.code)) {
      return error instanceof RuntimeRpcFailureError ? error.message || error.code : error.code
    }
    if (writeRefusals.has(error.code)) {
      return error.code
    }
  } else if (error.message === 'runtime_unavailable') {
    return error.message
  }
  return writeRefusals.has(error.message) ? error.message : undefined
}

export async function recordResearch(
  client: Pick<HandlerContext['client'], 'call'>,
  selector: string,
  requestId: string,
  input: string
) {
  let writes
  try {
    writes = prepare(selector, requestId, input)
  } catch (error) {
    if (error instanceof RuntimeClientError) {
      throw error
    }
    const field = error instanceof z.ZodError && error.issues[0]?.path.join('.')
    invalid(`Check the Loupist research JSON${field ? ` at ${field}` : ''}.`)
  }
  const { page, proposals, citationIds } = writes
  let stopped = false
  let attempted = false
  const save = async (action: () => Promise<{ result: Receipt }>): Promise<Receipt> => {
    if (stopped) {
      return { status: 'skipped' }
    }
    const first = !attempted
    attempted = true
    try {
      return (await action()).result
    } catch (error) {
      if (error instanceof Error && independentFailures.has(error.message)) {
        return { status: 'error', error: error.message }
      }
      stopped = true
      const reason = refusal(error)
      if (first && reason) {
        throw error
      }
      const denied = error instanceof Error && error.message === 'denied'
      return { status: 'error', error: reason ?? (denied ? 'denied' : 'unconfirmed') }
    }
  }
  const receipt = page && (await save(() => client.call<Receipt>('investment.lens', page)))
  const lens =
    receipt && citationIds && ['saved', 'unchanged'].includes(receipt.status)
      ? { ...receipt, citationIds }
      : receipt
  const world: Receipt[] = []
  for (const proposal of proposals) {
    world.push(await save(() => client.call<Receipt>('investment.knowledge', proposal)))
  }
  const receipts = lens ? [lens, ...world] : world
  const confirmed = receipts.filter((r) =>
    ['saved', 'unchanged', 'committed'].includes(r.status)
  ).length
  const status = confirmed === receipts.length ? 'complete' : confirmed ? 'partial' : 'failed'
  return { status, requestId, lens, world }
}
