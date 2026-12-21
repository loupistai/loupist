import { isReservedLensId } from '../../../shared/loupist/lens-id'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  evolutionEntry,
  lensPage,
  lensRules,
  lensSuggestion,
  type PageDraft,
  type CitationSnapshot,
  type LensPage
} from '../../../shared/loupist/lens-page'
import type { LensLibrary } from './store'
import { digest } from './files'
import { citationRefs, guardEvidence } from './guards'
import {
  changesHumanText,
  mergeAppend,
  mergeText,
  omitUserSections,
  restoreUserSections,
  type SectionPatch
} from './markdown'

type Actor = 'agent' | 'user'

function stage(
  library: LensLibrary,
  draft: PageDraft,
  baseRevision: number,
  headRevision: number,
  citations: CitationSnapshot[],
  summary: string
) {
  const evidence = citations.map((c) => ({ ...c, capturedAt: undefined }))
  const id = digest(JSON.stringify({ draft, baseRevision, headRevision, evidence, summary }))
  if (!library.suggestions.some((s) => s.id === id)) {
    library.suggestions.push(
      lensSuggestion.parse({
        id,
        pageId: draft.id,
        createdAt: new Date().toISOString(),
        draft,
        baseRevision,
        headRevision,
        citations,
        summary
      })
    )
  }
  return { status: 'staged_conflict', suggestionId: id, reason: 'user_edit_conflict' } as const
}

function mergeDraft(
  history: LensPage[],
  base: LensPage,
  head: LensPage,
  draft: PageDraft,
  append?: SectionPatch
): PageDraft | undefined {
  const original = omitUserSections(base.body)
  const current = omitUserSections(head.body)
  let next = mergeText(original, current, draft.body)
  if (
    next === undefined &&
    append &&
    history.every((p) => p.revision <= base.revision || p.updatedBy === 'agent')
  ) {
    next = mergeAppend(original, current, append)
  }
  if (next === undefined || changesHumanText(history, next)) {
    return
  }
  const updated = { ...draft, body: next }
  for (const field of ['title', 'aliases', 'tags', 'entities', 'peers'] as const) {
    if (isDeepStrictEqual(draft[field], base[field])) {
      Object.assign(updated, { [field]: head[field] })
    } else if (!isDeepStrictEqual(draft[field], head[field])) {
      if (
        !isDeepStrictEqual(base[field], head[field]) ||
        history.some(
          (p, i) => p.updatedBy !== 'agent' && !isDeepStrictEqual(p[field], history[i - 1]?.[field])
        )
      ) {
        return
      }
    }
  }
  return updated
}

export function savePage(
  library: LensLibrary,
  draft: PageDraft,
  expectedRevision: number,
  citations: CitationSnapshot[],
  actor: Actor,
  userInstructed = false,
  summary = '',
  append?: SectionPatch
) {
  const history = library.revisions.filter((p) => p.id === draft.id)
  const head = library.pages.find((p) => p.id === draft.id)
  const base = history.find((p) => p.revision === expectedRevision)
  const agent = actor === 'agent'
  if (
    isReservedLensId(draft.id) ||
    (!head && (expectedRevision !== 0 || history.length)) ||
    (head && (!base || head.archived || (agent && head.restricted)))
  ) {
    throw new Error('lens_revision_conflict')
  }
  if (!agent && head && head.revision !== expectedRevision) {
    throw new Error('lens_revision_conflict')
  }
  if (agent && omitUserSections(draft.body) !== draft.body) {
    throw new Error('user_owned_section_protected')
  }
  const merged = !!head && head.revision !== expectedRevision
  let candidate = draft
  if (agent && head && base) {
    const safe = mergeDraft(history, base, head, draft, append)
    const references = safe && citationRefs(safe.body)
    if (
      !safe ||
      (!userInstructed &&
        citationRefs(omitUserSections(head.body)).some((id) => !references?.includes(id)))
    ) {
      return stage(library, draft, expectedRevision, head.revision, citations, summary)
    }
    candidate = safe
  }
  guardEvidence(
    library,
    candidate,
    citations,
    agent && draft.kind === 'method' && !userInstructed,
    agent
  )
  const body = agent && head ? restoreUserSections(head.body, candidate.body) : candidate.body
  if (head && !citations.length && isDeepStrictEqual({ ...head, ...candidate, body }, head)) {
    return { status: 'unchanged', id: draft.id, revision: head.revision, merged } as const
  }
  const page = lensPage.parse({
    ...candidate,
    body,
    revision: (head?.revision ?? 0) + 1,
    updatedAt: new Date().toISOString(),
    updatedBy: actor,
    archived: false,
    restricted: head?.restricted ?? false
  })
  return publish(library, page, citations, summary, merged)
}

function publish(
  library: LensLibrary,
  page: LensPage,
  citations: CitationSnapshot[],
  summary: string,
  merged: boolean
) {
  const entry = evolutionEntry.parse({
    id: randomUUID(),
    pageId: page.id,
    recordedAt: page.updatedAt,
    author: page.updatedBy,
    summary,
    revision: page.revision,
    citationIds: citationRefs(omitUserSections(page.body)),
    merged
  })
  library.pages = library.pages.filter((p) => p.id !== page.id)
  library.pages.push(page)
  library.revisions.push(structuredClone(page))
  library.citations.push(...citations)
  library.evolution.push(entry)
  return { status: 'saved', id: page.id, revision: page.revision, merged } as const
}

export function archivePage(
  library: LensLibrary,
  id: string,
  expectedRevision: number,
  actor: Actor,
  approved = false
) {
  const head = library.pages.find((p) => p.id === id)
  if (!head || head.revision !== expectedRevision || head.archived) {
    throw new Error('lens_revision_conflict')
  }
  if (
    actor === 'agent' &&
    (head.restricted ||
      (!approved &&
        (omitUserSections(head.body) !== head.body ||
          library.revisions.some((p) => p.id === id && p.updatedBy !== 'agent'))))
  ) {
    throw new Error('user_owned_section_protected')
  }
  return publish(
    library,
    {
      ...head,
      updatedBy: actor,
      archived: true,
      revision: head.revision + 1,
      updatedAt: new Date().toISOString()
    },
    [],
    '',
    false
  )
}

export function resolveSuggestion(
  library: LensLibrary,
  id: string,
  accept: boolean,
  expectedRevision: number
) {
  const suggestion = library.suggestions.find((s) => s.id === id)
  const head = library.pages.find((p) => p.id === suggestion?.pageId)
  if (
    !suggestion ||
    isReservedLensId(suggestion.pageId) ||
    suggestion.pageId !== suggestion.draft.id ||
    !head ||
    head.revision !== expectedRevision ||
    (accept && suggestion.headRevision !== head.revision)
  ) {
    throw new Error('lens_revision_conflict')
  }
  const result = accept
    ? savePage(
        library,
        { ...suggestion.draft, body: restoreUserSections(head.body, suggestion.draft.body) },
        expectedRevision,
        suggestion.citations,
        'user',
        true,
        suggestion.summary
      )
    : { status: 'dismissed' as const, id }
  library.suggestions = library.suggestions.filter((s) => s.id !== id)
  return result
}

export function saveRules(
  library: LensLibrary,
  body: string,
  enabled: boolean,
  expectedRevision: number
) {
  const rules = library.rules
  if (rules.revision !== expectedRevision) {
    throw new Error('lens_revision_conflict')
  }
  if (rules.body !== body || rules.enabled !== enabled) {
    library.rules = lensRules.parse({ body, enabled, revision: rules.revision + 1 })
  }
  return { revision: library.rules.revision, enabled: library.rules.enabled }
}
