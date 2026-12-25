import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { z } from 'zod'
import { isReservedLensId, pageId } from '../../../shared/loupist/lens-id'
import { lensPage, type LensPage } from '../../../shared/loupist/lens-page'
import {
  normalize,
  split,
  omitUserSections,
  restoreUserSections
} from '../../../shared/loupist/lens-sections'
import type { LensRequest } from '../../../shared/loupist/lens-request'
import { requireThat } from '../contract'
import { matchIdentity, type IdentityReviews } from '../knowledge/world-binding-adapter'
import { publish } from './authoring'
import { citationRefs, citationForPage } from './guards'
import { linkKey, linkTitles } from './index'
import { digest } from './files'
import type { LensLibrary } from './store'

const receipt = lazyZodSchema(() =>
  z.object({
    tx: z.string(),
    pages: z.array(z.object({ id: pageId, after: z.int().positive() }))
  })
)
const protectedText = (body: string) =>
  split(body)
    .filter((s) => s.owned)
    .map((s) => s.text)
function replacePublic(original: string, body: string) {
  const result = restoreUserSections(original, body)
  requireThat(
    JSON.stringify(protectedText(result)) === JSON.stringify(protectedText(original)),
    'user_owned_section_protected'
  )
  return result
}
export function curate(
  lib: LensLibrary,
  request: LensRequest,
  actor: 'user' | 'agent',
  reviews?: IdentityReviews,
  readOnly = new Set<string>()
) {
  const { action, id, input, expectedRevision } = request
  const tx = digest(JSON.stringify([action, id, expectedRevision, input]))
  const transactions = lib.receipts
    .filter((s) => s.startsWith('tx1:'))
    .map((s) => receipt.parse(JSON.parse(s.slice(4))))
  const previous = transactions.find((t) => t.tx === tx)
  if (previous) {
    return { status: 'saved', ...previous, replayed: true }
  }
  const changes: LensPage[] = []
  function current(target: string | undefined, revision: number | undefined) {
    const page = lib.pages.find((p) => p.id === target)
    requireThat(
      page &&
        !readOnly.has(page.id) &&
        page.updatedBy !== 'import' &&
        !page.restricted &&
        !isReservedLensId(page.id) &&
        page.revision === revision,
      'lens_revision_conflict'
    )
    return page
  }
  function update(base: LensPage, body: string, prior = base) {
    const page = lensPage.parse({
      ...prior,
      revision: base.revision + 1,
      updatedBy: actor,
      updatedAt: new Date().toISOString(),
      body: replacePublic(base.body, body)
    })
    changes.push(page)
  }
  function undo(head: LensPage) {
    const prior = lib.revisions.find((r) => r.id === head.id && r.revision === head.revision - 1)
    if (!prior) {
      requireThat(
        head.revision === 1 && action === 'tx.undo' && !protectedText(head.body).length,
        'lens_revision_conflict'
      )
      update(head, omitUserSections(head.body), { ...head, archived: true })
    } else {
      requireThat(!prior.restricted, 'denied')
      update(head, omitUserSections(prior.body), prior)
    }
  }
  if (action === 'tx.undo') {
    const target = transactions.find((t) => t.tx === id)
    requireThat(target, 'invalid_request')
    for (const row of target.pages) {
      undo(current(row.id, row.after))
    }
  } else {
    const page = current(id, expectedRevision)
    const body = omitUserSections(page.body)
    if (action === 'page.undo') {
      requireThat(
        !transactions.some(
          (t) =>
            t.pages.length > 1 && t.pages.some((r) => r.id === page.id && r.after === page.revision)
        ),
        'lens_revision_conflict'
      )
      undo(page)
    } else if (action === 'page.merge') {
      const data = z
        .strictObject({ source: pageId, sourceRevision: z.int().positive() })
        .parse(input)
      const source = current(data.source, data.sourceRevision)
      requireThat(
        !source.archived && !page.archived && source.id !== page.id && source.kind === page.kind,
        'invalid'
      )
      if (page.kind === 'entity') {
        requireThat(
          page.entities.length <= 1 &&
            source.entities.length <= 1 &&
            matchIdentity(
              page.entities[0] ?? { key: page.id, name: page.title },
              source.entities[0] ?? { key: source.id, name: source.title },
              reviews
            ),
          'conflict'
        )
      }
      const aliases = [...new Set([...page.aliases, ...source.aliases, source.title])]
      requireThat(aliases.length <= 64, 'invalid')
      update(page, `${body}\n\n${omitUserSections(source.body)}`, {
        ...page,
        aliases
      })
      update(source, `[[${page.id}]]\n`, { ...source, archived: true })
    } else {
      requireThat(action === 'page.split' && !page.archived, 'invalid')
      const target = z
        .strictObject({ id: pageId, title: z.string(), heading: z.string().min(1) })
        .parse(input)
      requireThat(
        !isReservedLensId(target.id) &&
          (page.kind === 'entity'
            ? target.id.startsWith('note/')
            : target.id.startsWith(`${page.kind}/`)) &&
          !lib.pages.some((p) => p.id === target.id) &&
          !lib.revisions.some((p) => p.id === target.id),
        'lens_revision_conflict'
      )
      const sections = split(body)
      const selected = sections.filter((s) => s.depth && s.heading === normalize(target.heading))
      requireThat(selected.length === 1, 'invalid')
      const start = sections.indexOf(selected[0])
      let end = start + 1
      while (end < sections.length && sections[end].depth > selected[0].depth) {
        end++
      }
      const moved = sections
        .splice(start, end - start)
        .map((s) => s.text)
        .join('')
      update(page, `${sections.map((s) => s.text).join('')}\n[[${target.id}]]\n`)
      changes.push(
        lensPage.parse({
          ...page,
          id: target.id,
          title: target.title,
          kind: target.id.split('/')[0],
          aliases: [],
          entities: [],
          peers: [],
          revision: 1,
          updatedAt: new Date().toISOString(),
          updatedBy: actor,
          body: replacePublic('', moved)
        })
      )
    }
  }
  const participants = new Set(changes.map((p) => p.id))
  for (const page of changes) {
    for (const ref of citationRefs(omitUserSections(page.body))) {
      const citation = lib.citations.find(
        (c) =>
          c.id === ref &&
          c.pageIds.some((source) => participants.has(source) && citationForPage(c, source))
      )
      requireThat(citation, 'missing_citation')
      if (!citation.pageIds.includes(page.id)) {
        requireThat(citation.pageIds.length < 128, 'invalid_citation')
        citation.pageIds.push(page.id)
      }
    }
    publish(lib, page, [], action, false)
  }
  const result = { tx, pages: changes.map((p) => ({ id: p.id, after: p.revision })) }
  lib.receipts.push(`tx1:${JSON.stringify(result)}`)
  return { status: 'saved', ...result }
}

export function lintPages(
  lib: LensLibrary,
  pages: LensPage[],
  reviews?: IdentityReviews,
  selected = pages
) {
  const titles = linkTitles(pages.filter((p) => !p.archived))
  return selected.flatMap((page) => {
    const body = omitUserSections(page.body)
    const issues: string[] = []
    if (
      citationRefs(body).some(
        (id) => !lib.citations.some((c) => c.id === id && citationForPage(c, page.id))
      )
    ) {
      issues.push('missing_citation')
    }
    if (body.length > 12000) {
      issues.push('long_page')
    }
    if (
      [...body.matchAll(/\[\[([^\]#|\n]{1,512})(?:[#|][^\]\n]*)?\]\]/g)].some(
        (m) => titles.get(linkKey(m[1]))?.size !== 1
      )
    ) {
      issues.push('unresolved_link')
    }
    if (
      page.kind === 'entity' &&
      pages.some(
        (p) =>
          p !== page &&
          p.kind === 'entity' &&
          matchIdentity(
            p.entities[0] ?? { key: p.id, name: p.title },
            page.entities[0] ?? { key: page.id, name: page.title },
            reviews
          )
      )
    ) {
      issues.push('duplicate_entity')
    }
    return issues.length ? [{ id: page.id, issues }] : []
  })
}
