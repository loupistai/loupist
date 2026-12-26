import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import {
  citationSnapshot,
  lensSuggestion,
  pageDraft,
  type CitationSnapshot,
  type LensPage,
  type LensSuggestion
} from '../../../shared/loupist/lens-page'
import { isPublicSourceUrl } from '../../../shared/loupist/public-source-url'
import { mentions, normalize } from '../../../shared/loupist/world-fields'
import type { WorldHit } from '../../../shared/loupist/world-query'
import { omitUserSections, restoreUserSections } from '../lens-wiki/markdown'
import { guardEvidence, citationRefs } from '../lens-wiki/guards'
import { digest } from '../lens-wiki/files'
import { pickDraft } from '../lens-wiki/page-input'
import type { LensLibrary } from '../lens-wiki/store'
import { requireThat } from '../contract'
import { integrateReview, reviewPacket, sourceWindows } from './packet'

const proposalKinds = [
  'world_distillation',
  'contradiction_review',
  'stale_refresh',
  'split_proposal',
  'duplicate_merge'
] as const
export type ProposalKind = (typeof proposalKinds)[number]
const answer = lazyZodSchema(() =>
  z.strictObject({
    heading: z.string().trim().min(1).max(256).optional(),
    sentences: z
      .array(
        z.strictObject({
          handle: z.int().min(0).max(5),
          quote: z.string().min(1).max(800),
          text: z.string().trim().min(1).max(480)
        })
      )
      .max(6)
  })
)
const structural = (kind: ProposalKind) => kind === 'duplicate_merge' || kind === 'split_proposal'
export type Passage = Pick<
  WorldHit,
  | 'revisionId'
  | 'from'
  | 'to'
  | 'url'
  | 'title'
  | 'excerpt'
  | 'historical'
  | 'contested'
  | 'recordedAt'
> & {
  metric?: string
  supersedes?: { priorDate: string; effectiveDate: string }
  prior?: { revisionId: string; excerpt: string }
}
export type Topic = {
  pageId: string
  revision: number
  kind: ProposalKind
  evidence: Passage[]
  related?: string
  relatedRevision?: number
}
export function evidenceFingerprint(topic: Topic) {
  const { kind, pageId, evidence, related } = topic
  if (structural(kind)) {
    return digest(JSON.stringify([kind, [pageId, related ?? pageId].sort()]))
  }
  const sources = evidence.map((s) =>
    JSON.stringify([
      s.url,
      s.excerpt,
      s.contested,
      ...(s.metric || s.supersedes ? [s.metric, s.supersedes] : [])
    ])
  )
  return digest(JSON.stringify([pageId, kind, [...new Set(sources)].sort()]))
}
function citation(page: LensPage, source: Passage, quote: string) {
  requireThat(
    source.url &&
      isPublicSourceUrl(source.url) &&
      source.excerpt.includes(quote) &&
      (quote.trim().length >= 8 ||
        (source.metric && quote === source.excerpt && /\p{N}/u.test(quote))),
    'invalid_citation'
  )
  return citationSnapshot.parse({
    id: digest(JSON.stringify([page.id, source.revisionId, quote])),
    pageIds: [page.id],
    sourceType: source.metric ? 'dataset' : 'article',
    origin: 'external_source',
    capturedAt: source.recordedAt,
    title: source.title,
    url: source.url,
    quote
  })
}
function collectCitations(lib: LensLibrary, page: LensPage) {
  const visible = new Set(citationRefs(omitUserSections(page.body)))
  const stored = new Map(lib.citations.map((item) => [item.id, item]))
  const incoming = new Map<string, CitationSnapshot>()
  function reference(source: Passage, quote: string) {
    const item = citation(page, source, quote)
    let id = item.id
    // A historical or private reference must remain separate from a fresh public citation.
    for (let index = 1; stored.has(id); index++) {
      const previous = stored.get(id)!
      if (
        visible.has(id) &&
        previous.pageIds.includes(page.id) &&
        previous.origin === item.origin &&
        previous.sourceType === item.sourceType &&
        previous.url === item.url &&
        previous.quote === item.quote
      ) {
        return id
      }
      id = digest(JSON.stringify([item.id, index]))
    }
    incoming.set(id, { ...item, id })
    return id
  }
  return { reference, pending: () => [...incoming.values()] }
}
function subject(lib: LensLibrary, topic: Topic) {
  const page = lib.pages.find((p) => p.id === topic.pageId)
  requireThat(
    page &&
      page.revision === topic.revision &&
      !page.archived &&
      !page.restricted &&
      page.updatedBy !== 'import' &&
      page.kind !== 'method' &&
      !page.id.startsWith('thesis/migrated-'),
    'stale'
  )
  if (topic.kind === 'duplicate_merge') {
    const other = lib.pages.find((p) => p.id === topic.related)
    requireThat(
      other &&
        other !== page &&
        other.revision === topic.relatedRevision &&
        !other.archived &&
        !other.restricted &&
        other.updatedBy !== 'import',
      'stale'
    )
  }
  const veto = evidenceFingerprint(topic)
  requireThat(
    lib.suggestions.length < 5 &&
      !lib.suggestions.some((s) => s.pageId === page.id) &&
      !lib.receipts.includes(`permanent:${veto}`) &&
      !lib.receipts.includes(`until_new_evidence:${veto}`) &&
      !lib.receipts.includes(`accepted:${veto}`),
    'stale'
  )
  return page
}
export function preparePacket(lib: LensLibrary, topic: Topic) {
  const page = subject(lib, topic)
  const draft = pickDraft(page, false)
  requireThat(topic.evidence.length > 0 && topic.evidence.length <= 6, 'missing_citation')
  const citations = collectCitations(lib, page)
  for (const source of topic.evidence) {
    citations.reference(source, source.excerpt)
  }
  guardEvidence(lib, draft, citations.pending(), false, true)
  return reviewPacket(page.title, draft.body, topic)
}

export function verifyChanges(before: string, after: string) {
  const refs = new Set(citationRefs(after))
  requireThat(
    citationRefs(omitUserSections(before)).every((id) => refs.has(id)),
    'missing_citation'
  )
  requireThat(omitUserSections(after) === after, 'user_owned_section_protected')
  restoreUserSections(before, after)
}
function validSentence(text: string) {
  requireThat(
    text.length <= 480 &&
      !/[\p{Cc}\p{Cf}<>[\]`#]/u.test(text) &&
      !/(?:https?:|www\.|[a-f0-9]{64})/i.test(text),
    'invalid'
  )
}

function groundedSentence(kind: ProposalKind, source: Passage, quote: string, text: string) {
  validSentence(text)
  const exact = quote.trim()
  if (source.metric) {
    requireThat(quote === source.excerpt && text === exact, 'invalid')
  }
  if (/\p{N}/u.test(text)) {
    requireThat(text === exact, 'invalid')
  }
  if (structural(kind)) {
    const line = normalize(exact)
    requireThat(
      mentions(line, normalize(source.from)) &&
        (kind !== 'split_proposal' || mentions(line, normalize(source.to))),
      'invalid_citation'
    )
  }
  // A shortened quote and paraphrase can both omit the same distinguishing suffix.
  const lines = source.excerpt.split(/\r?\n/)
  const numeric = lines.some((line) => line.includes(quote) && /\p{N}/u.test(line))
  if (structural(kind) || numeric || /\p{N}/u.test(quote)) {
    requireThat(
      lines.some((line) => line.trim() === exact),
      'invalid_citation'
    )
    validSentence(exact)
    return exact
  }
  return text
}

export function stageSuggestion(lib: LensLibrary, topic: Topic, raw: string) {
  requireThat(Buffer.byteLength(raw) <= 8192, 'invalid')
  const { heading, sentences } = answer.parse(JSON.parse(raw))
  if (!sentences.length) {
    return false
  }
  const page = subject(lib, topic)
  const draft = pickDraft(page, false)
  requireThat(topic.kind === 'contradiction_review' || sentences.length <= 3, 'invalid')
  if (structural(topic.kind)) {
    requireThat(sentences.length === 1 && sentences[0].handle === 0, 'invalid')
  }
  const citations = collectCitations(lib, page)
  const lines = sentences.map((sentence) => {
    const { handle, quote } = sentence
    const source = topic.evidence[handle]
    requireThat(
      source && sourceWindows(source).some((window) => window.includes(quote)),
      'invalid_citation'
    )
    sentence.text = groundedSentence(topic.kind, source, quote, sentence.text)
    const id = citations.reference(source, quote)
    return `- ${sentence.text} [^${id}]`
  })
  if (topic.kind === 'contradiction_review') {
    requireThat(
      topic.evidence.every((s, i) => !s.contested || sentences.some((x) => x.handle === i)),
      'missing_citation'
    )
  }
  if (topic.kind === 'stale_refresh' && topic.evidence.some((s) => s.supersedes)) {
    requireThat(topic.evidence[sentences[0].handle].supersedes, 'missing_citation')
  }
  const prior = topic.evidence[sentences[0].handle].prior
  const retired =
    topic.kind === 'stale_refresh' && prior && !/[\r\n~]/u.test(prior.excerpt)
      ? {
          quote: prior.excerpt,
          id: digest(JSON.stringify([page.id, prior.revisionId, prior.excerpt]))
        }
      : undefined
  const body = integrateReview(draft.body, lines, heading, retired)
  verifyChanges(page.body, body)
  const next = pageDraft.parse({ ...draft, body })
  const incoming = citations.pending()
  guardEvidence(lib, next, incoming, false, true)
  const vetoKey = evidenceFingerprint(topic)
  const id = digest(JSON.stringify([vetoKey, page.revision, body]))
  const preview = sentences.map((s) => s.text).join(' ')
  const summary = Buffer.byteLength(preview) <= 2048 ? preview : sentences[0].text
  lib.suggestions.push(
    lensSuggestion.parse({
      id,
      pageId: page.id,
      baseRevision: page.revision,
      headRevision: page.revision,
      createdAt: new Date().toISOString(),
      draft: next,
      citations: incoming,
      summary
    })
  )
  lib.receipts.push(['curate1', id, topic.kind, vetoKey].join(':'))
  return true
}
export function reviewMetadata(lib: LensLibrary, item: LensSuggestion) {
  const row = lib.receipts.find((s) => s.startsWith(`curate1:${item.id}:`))
  if (!row) {
    return
  }
  const [, , kind, vetoKey] = row.split(':')
  const value = proposalKinds.find((k) => k === kind)
  requireThat(value && /^[a-f0-9]{64}$/.test(vetoKey), 'invalid_lens_suggestion')
  return { kind: value, vetoKey, permanent: structural(value) }
}
