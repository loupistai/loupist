import { requireThat } from '../contract'
import { reviewMetadata } from '../curation/provenance'
import { lensHistoryLimit, type LensRequest } from '../../../shared/loupist/lens-request'
import type { LensPage } from '../../../shared/loupist/lens-page'
import type { LensLibrary } from './store'
import { pickDraft } from './page-input'
import { digest } from './files'
import { omitUserSections } from './markdown'

export function pageHistory(
  lib: LensLibrary,
  request: LensRequest,
  head: LensPage,
  desktop: boolean
) {
  const rows = lib.revisions.filter((p) => p.id === head.id && (desktop || !p.restricted))
  if (request.historyRevision !== undefined) {
    const selected = rows.find((p) => p.revision === request.historyRevision)
    if (!selected) {
      return []
    }
    return [
      desktop
        ? selected
        : {
            ...pickDraft(selected, false),
            revision: selected.revision,
            updatedBy: selected.updatedBy,
            updatedAt: selected.updatedAt
          }
    ]
  }
  const start = request.offset ?? 0
  if (request.historyBodies && !desktop) {
    return rows.slice(start, start + Math.min(lensHistoryLimit, request.limit ?? 10)).map((p) => ({
      ...pickDraft(p, false),
      revision: p.revision,
      updatedBy: p.updatedBy,
      updatedAt: p.updatedAt
    }))
  }
  return rows
    .toReversed()
    .slice(start, start + Math.min(lensHistoryLimit, request.limit ?? lensHistoryLimit))
    .map(({ id, revision, updatedBy, updatedAt, title, archived }) => ({
      id,
      revision,
      updatedBy,
      updatedAt,
      title,
      archived
    }))
}

export function suggestionPreviews(
  lib: LensLibrary,
  request: LensRequest,
  pages: LensPage[],
  desktop: boolean,
  id?: string
) {
  const visible = new Map(pages.map((p) => [p.id, p]))
  const items = lib.suggestions.filter((s) => visible.has(s.pageId) && (!id || s.pageId === id))
  const start = request.offset ?? 0
  if (desktop) {
    return (request.limit ? items.slice(start, start + request.limit) : items).map((s) => ({
      ...s,
      kind: reviewMetadata(lib, s)?.kind ?? s.kind ?? 'conflict',
      rationale: s.rationale ?? s.summary,
      vetoKey:
        reviewMetadata(lib, s)?.vetoKey ??
        s.vetoKey ??
        digest(
          JSON.stringify([
            s.pageId,
            s.headRevision,
            s.draft.body,
            s.citations.map((c) => ({ ...c, capturedAt: undefined }))
          ])
        )
    }))
  }
  return items.slice(start, start + (request.limit ?? 10)).map((s) => {
    const current = visible.get(s.pageId)
    requireThat(current, 'stale')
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
