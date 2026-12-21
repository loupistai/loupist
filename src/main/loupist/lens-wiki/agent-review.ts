import { evolutionInput, type LensRequest } from '../../../shared/loupist/lens-request'
import { checkDefinition } from '../../../shared/loupist/lens-wiki'
import { citationId, type LensPage } from '../../../shared/loupist/lens-page'
import type { LensLibrary } from './store'
import type { LensWork } from './worker'
import { digest } from './files'
import { visibleEvolution } from './forecasts'
import { pickDraft } from './page-input'
import { omitUserSections } from './markdown'
import { requireThat } from '../contract'

export function pageHistory(
  lib: LensLibrary,
  request: LensRequest,
  head: LensPage,
  desktop: boolean
) {
  const rows = lib.revisions.filter((p) => p.id === head.id && (desktop || !p.restricted))
  if (desktop) {
    return rows
  }
  const start = request.offset ?? 0
  return rows.slice(start, start + (request.limit ?? 10)).map((p) => ({
    ...pickDraft(p, false),
    revision: p.revision,
    updatedBy: p.updatedBy,
    updatedAt: p.updatedAt
  }))
}

export function suggestionPreviews(
  lib: LensLibrary,
  request: LensRequest,
  pages: LensPage[],
  desktop: boolean,
  id?: string
) {
  const visible = new Set(pages.map((p) => p.id))
  const items = lib.suggestions.filter((s) => visible.has(s.pageId) && (!id || s.pageId === id))
  const start = request.offset ?? 0
  if (desktop) {
    return request.limit ? items.slice(start, start + request.limit) : items
  }
  return items.slice(start, start + (request.limit ?? 10)).map((s) => {
    const current = pages.find((p) => p.id === s.pageId)!
    return {
      id: s.id,
      pageId: s.pageId,
      baseRevision: s.baseRevision,
      headRevision: s.headRevision,
      current: pickDraft(current, false),
      revision: current.revision,
      draft: { ...s.draft, body: omitUserSections(s.draft.body) }
    }
  })
}

function reviewTarget(lib: LensLibrary, request: LensRequest, pages: LensPage[], work: LensWork) {
  const { action, input, id } = request
  const head = pages.find((p) => p.id === id)
  const version = (p: LensPage) => ({ id: p.id, title: p.title, revision: p.revision })
  switch (action) {
    case 'page.archive':
      return work.review && head ? version(head) : undefined
    case 'rules.toggle':
    case 'rules.set':
      if (!work.review) {
        return
      }
      requireThat(input?.userInstructed === true, 'user_instruction_required')
      requireThat(lib.rules.revision === input.expectedRevision, 'lens_revision_conflict')
      return lib.rules
    case 'suggestion.resolve': {
      const item = lib.suggestions.find((s) => s.id === id)
      const page = pages.find((p) => p.id === item?.pageId)
      requireThat(item && page && !page.archived, 'denied')
      return {
        page: version(page),
        current: pickDraft(page, false),
        draft: { ...item.draft, body: omitUserSections(item.draft.body) },
        citations: item.citations
      }
    }
    case 'check.upsert':
    case 'check.remove': {
      const key = action === 'check.remove' ? citationId.parse(id) : checkDefinition.parse(input).id
      const check = lib.checks.find((c) => c.id === key)
      if (!check || check.createdBy === 'agent') {
        return
      }
      const page = pages.find((p) => p.id === check.pageId)
      requireThat(page && (action === 'check.remove' || page === head), 'denied')
      return { page: version(page), check }
    }
    case 'evolution.add': {
      const p = evolutionInput.parse(input).prediction
      if (!head || p?.kind !== 'review') {
        return
      }
      const related = visibleEvolution(lib, head, false).filter(
        (e) =>
          e.id === p.forecastId ||
          (e.prediction?.kind === 'review' && e.prediction.forecastId === p.forecastId)
      )
      if (related.some((e) => e.author === 'user')) {
        return { page: version(head), related }
      }
      return undefined
    }
    default:
      return undefined
  }
}

// Approval travels only on the in-process work envelope, never on a CLI request.
export function reviewLensChange(
  lib: LensLibrary,
  work: LensWork,
  request: LensRequest,
  pages: LensPage[]
) {
  if (work.actor === 'user') {
    return
  }
  const current = reviewTarget(lib, request, pages, work)
  if (!current) {
    requireThat(typeof work.review !== 'object', 'lens_revision_conflict')
    return
  }
  requireThat(!work.passive && work.review, 'denied')
  const key = digest(JSON.stringify([work.scopeKey, request, current]))
  if (work.review === 'preview') {
    return { ownerReview: key, current }
  }
  requireThat(work.review.approved === key, 'lens_revision_conflict')
  return 'approved' as const
}
