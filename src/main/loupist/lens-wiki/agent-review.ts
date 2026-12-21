import type { LensRequest } from '../../../shared/loupist/lens-request'
import type { LensPage } from '../../../shared/loupist/lens-page'
import type { LensLibrary } from './store'
import { pickDraft } from './page-input'
import { omitUserSections } from './markdown'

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
