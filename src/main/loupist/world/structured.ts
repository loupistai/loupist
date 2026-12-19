import { createHash, randomUUID } from 'node:crypto'
import {
  importPreview,
  replayedImport,
  type ImportPreview,
  type StructuredInput
} from '../../../shared/loupist/import'
import { canonicalSourceUrl } from '../../../shared/loupist/public-source-url'
import { normalize } from '../../../shared/loupist/world-fields'
import { clampUtf8TextPrefix } from '../../../shared/text/utf8-byte-limits'
import { WORLD_LABEL_BYTES } from '../../../shared/world-editor'
import { key, requireThat } from '../contract'
import { evidence, type replay } from './history'
import type { AuthorResult, AuthorTurn, JournalOperation } from './operation'

type ReplayRecords = ReturnType<typeof replay>['records']
type SaveEdit = Extract<
  ReplayRecords extends Map<string, { revision: infer _R }>
    ? Parameters<ReturnType<typeof replay>['check']>[0]
    : never,
  { op: 'save' }
>

export function hasDuplicateEdge(
  records: ReplayRecords,
  origins: Record<string, readonly string[] | undefined>,
  edit: SaveEdit,
  isRestricted: (origin: readonly string[] | undefined) => boolean
): boolean {
  for (const { revision } of records.values()) {
    if (
      (revision.audience === 'project' || !isRestricted(origins[revision.revisionId])) &&
      revision.current &&
      revision.available &&
      normalize(revision.from) === normalize(edit.from) &&
      normalize(revision.to) === normalize(edit.to) &&
      normalize(revision.relation) === normalize(edit.relation)
    ) {
      return true
    }
  }
  return false
}

export function findDuplicateChatEdge(records: ReplayRecords, edit: SaveEdit): string | undefined {
  const incomingUrl = edit.url ? canonicalSourceUrl(edit.url) : undefined
  const incomingExcerpt = normalize(edit.source.slice(edit.start, edit.end))
  const incomingPublisher = edit.publisher ?? ''
  for (const { revision } of records.values()) {
    if (
      revision.audience === 'project' &&
      revision.current &&
      revision.available &&
      normalize(revision.from) === normalize(edit.from) &&
      normalize(revision.to) === normalize(edit.to) &&
      normalize(revision.relation) === normalize(edit.relation) &&
      normalize(revision.publisher ?? '') === normalize(incomingPublisher) &&
      normalize(revision.source.slice(revision.start, revision.end)) === incomingExcerpt &&
      (incomingUrl && revision.url
        ? canonicalSourceUrl(revision.url) === incomingUrl
        : !incomingUrl && !revision.url && normalize(revision.title) === normalize(edit.title))
    ) {
      return revision.revisionId
    }
  }
  return undefined
}

// The journal uses UUID-shaped request keys. Bind retries to their original workspace and channel.
export function journalRequestId(...parts: unknown[]) {
  const hash = key('world.request', ...parts)
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `4${hash.slice(13, 16)}`,
    `8${hash.slice(17, 20)}`,
    hash.slice(20, 32)
  ].join('-')
}

function figureTitle(base: string, sourceTitle?: string) {
  if (!sourceTitle) {
    return base
  }
  return clampUtf8TextPrefix(`${base} · ${sourceTitle}`, WORLD_LABEL_BYTES).trimEnd()
}

export function reviewedChanges(
  input: StructuredInput,
  preview: ImportPreview,
  author: string,
  destination: string,
  history: ReturnType<typeof replay>,
  requestId?: string,
  skipExisting = false
) {
  const bytes = Buffer.from(input.raw)
  const existing = skipExisting ? preview.existingRevisions : undefined
  return preview.batch.figures.flatMap((f, index) => {
    if (existing?.[index]) {
      return []
    }
    const { measurement: m } = f.observation
    const source = bytes.subarray(f.start, f.end).toString()
    const edit = {
      op: 'save',
      requestId: requestId ? journalRequestId('figure', requestId, index) : randomUUID(),
      reviewed: true,
      available: true,
      source,
      start: 0,
      end: source.length,
      title: figureTitle(f.title, input.title),
      ...(input.url && { url: input.url }),
      ...(input.publisher && { publisher: input.publisher }),
      from: f.subject.symbol ?? f.subject.name,
      relation: m.metric,
      to: f.amount
    } as const
    const previous = history.receipts.get(edit.requestId)
    const object = evidence(destination, edit).object
    if (previous) {
      requireThat(
        previous.importDigest === preview.batch.digest && previous.revisionId === object.revision,
        'conflict'
      )
    } else {
      history.check(edit)
    }
    return [
      {
        author,
        recordedAt: new Date().toISOString(),
        edit,
        object
      }
    ]
  })
}

export function executeStructured(
  structured: NonNullable<
    Extract<AuthorTurn['value'], { purpose: 'editor' | 'graph' }>['structured']
  >,
  generation: number,
  author: string,
  destination: string,
  history: ReturnType<typeof replay>,
  journal: (op: JournalOperation) => unknown,
  verify: () => void,
  retain: () => void
): AuthorResult {
  const { input, requestId, desktop, chat, immediate } = structured
  let { review } = structured
  const operation = {
    kind: 'structured' as const,
    generation,
    input,
    desktop,
    chat,
    ...(requestId ? { requestId } : {})
  }
  const rawPreview = journal(operation)
  if (
    rawPreview &&
    typeof rawPreview === 'object' &&
    'replayed' in rawPreview &&
    rawPreview.replayed === true
  ) {
    const replayed = replayedImport.parse(rawPreview)
    requireThat(replayed.digest === createHash('sha256').update(input.raw).digest('hex'), 'stale')
    retain()
    return { revisions: [], replayed: true, replayedImport: replayed }
  }
  const preview = importPreview.parse(rawPreview)
  const { batch } = preview
  // Automatic CLI imports preview and approve one generation in the same worker turn.
  if (immediate) {
    requireThat(
      requestId &&
        review === undefined &&
        input.connector === undefined &&
        input.rank === undefined,
      'denied'
    )
    requireThat(batch.digest === createHash('sha256').update(input.raw).digest('hex'), 'stale')
    if (!batch.chart && !batch.issues?.length && batch.figures.length) {
      review = preview.review
    }
  }
  if (review !== undefined) {
    requireThat(review === preview.review && batch.figures.length > 0, 'stale')
    if (requestId) {
      // Upgraded v0.3.3 journals have per-row receipts without a batch row in world_receipt.
      const bytes = Buffer.from(input.raw)
      const legacyRevisionIds: string[] = []
      let priorCount = 0
      let allMatch = true
      const hasExtraRow = history.receipts.has(
        journalRequestId('figure', requestId, batch.figures.length)
      )
      for (const [index, f] of batch.figures.entries()) {
        const id = journalRequestId('figure', requestId, index)
        const prev = history.receipts.get(id)
        if (!prev) {
          continue
        }
        requireThat(desktop || chat, 'conflict')
        priorCount++
        const source = bytes.subarray(f.start, f.end).toString()
        const edit = {
          op: 'save',
          requestId: id,
          reviewed: true,
          available: true,
          source,
          start: 0,
          end: source.length,
          title: figureTitle(f.title, input.title),
          ...(input.url && { url: input.url }),
          ...(input.publisher && { publisher: input.publisher }),
          from: f.subject.symbol ?? f.subject.name,
          relation: f.observation.measurement.metric,
          to: f.amount
        } as const
        const object = evidence(destination, edit).object
        if (
          prev.importDigest !== batch.digest ||
          prev.revisionId !== object.revision ||
          (chat && history.records.get(prev.revisionId)?.revision.audience !== 'project')
        ) {
          allMatch = false
        }
        legacyRevisionIds.push(object.revision)
      }
      if (priorCount > 0 || hasExtraRow) {
        requireThat(priorCount === batch.figures.length && !hasExtraRow && allMatch, 'conflict')
        verify()
        retain()
        const { existingRevisions: _ignored, ...restPreview } = preview
        return {
          revisions: [],
          replayed: true,
          preview: { ...restPreview, revisionIds: legacyRevisionIds }
        }
      }
    }
    const existing = chat ? preview.existingRevisions : undefined
    const changes = reviewedChanges(input, preview, author, destination, history, requestId, !!chat)
    verify()
    let next = 0
    const revisionIds = batch.figures.map(
      (_, i) => existing?.[i] ?? changes[next++].object.revision
    )
    requireThat(
      journal({ ...operation, approval: { review, changes } }) === generation + 1,
      'conflict'
    )
    return {
      revisions: [],
      preview: { ...preview, revisionIds }
    }
  }
  retain()
  return { revisions: [], preview }
}
