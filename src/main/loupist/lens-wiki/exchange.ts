import { isReservedLensId } from '../../../shared/loupist/lens-id'
import { parseBundleJson, portableText } from '../portable-bundle'
import { isPublicSourceUrl } from '../../../shared/loupist/public-source-url'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import {
  citationSnapshot,
  evolutionEntry,
  lensPage,
  lensRules,
  type LensPage
} from '../../../shared/loupist/lens-page'
import { validateSnapshot } from './checks'
import { lensCheck } from '../../../shared/loupist/lens-wiki'
import type { LensRequest } from '../../../shared/loupist/lens-request'
import { requireThat } from '../contract'
import { digest } from './files'
import { citationRefs } from './guards'
import { omitUserSections } from './markdown'
import type { LensLibrary } from './store'

const maxBytes = 8 * 1024 * 1024
const invalid = 'invalid_lens_bundle'
const envelope = lazyZodSchema(() =>
  z.strictObject({
    format: z.literal('loupist.lens.v1'),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    payload: z.strictObject({
      pages: lensPage.array(),
      citations: citationSnapshot.array(),
      checks: lensCheck.array(),
      revisions: lensPage.array().optional(),
      evolution: evolutionEntry.array().optional(),
      rules: lensRules.optional()
    })
  })
)
type Payload = z.infer<typeof envelope>['payload']

function validate(data: Payload) {
  const { pages, citations, checks, revisions = [], evolution = [] } = data
  requireThat(
    pages.length + citations.length + checks.length + revisions.length + evolution.length <= 10000,
    invalid
  )
  for (const group of [pages, checks, citations, evolution]) {
    requireThat(new Set(group.map((row) => row.id)).size === group.length, invalid)
  }
  const ids = new Map(pages.map((page) => [page.id, page]))
  const sources = new Map(citations.map((c) => [c.id, c]))
  const last = new Map<string, LensPage>()
  const used = new Set<string>()
  for (const page of [...revisions, ...pages]) {
    requireThat(
      ids.has(page.id) &&
        !page.restricted &&
        page.updatedBy !== 'legacy' &&
        !isReservedLensId(page.id),
      invalid
    )
    for (const id of citationRefs(page.body)) {
      requireThat(sources.get(id)?.pageIds.includes(page.id), invalid)
      used.add(id)
    }
  }
  for (const page of revisions) {
    requireThat(page.revision === (last.get(page.id)?.revision ?? 0) + 1, invalid)
    last.set(page.id, page)
  }
  for (const page of pages) {
    requireThat(
      data.revisions
        ? JSON.stringify(last.get(page.id)) === JSON.stringify(page)
        : page.revision === 1,
      invalid
    )
  }
  for (const item of evolution) {
    const page = ids.get(item.pageId)
    requireThat(
      data.revisions &&
        page &&
        item.revision <= page.revision &&
        item.citationIds.every((id) => sources.get(id)?.pageIds.includes(item.pageId)),
      invalid
    )
  }
  for (const item of citations) {
    requireThat(
      used.has(item.id) &&
        item.pageIds.every((id) => ids.has(id)) &&
        item.origin !== 'legacy' &&
        item.sourceType !== 'wiki' &&
        item.sourceType !== 'method',
      invalid
    )
  }
  for (const check of checks) {
    requireThat(ids.has(check.pageId) && validateSnapshot(check), invalid)
  }
  const encoded = JSON.stringify(data, (key, value: unknown) => {
    if (typeof value === 'string') {
      requireThat(
        key === 'url' ? isPublicSourceUrl(value) : portableText(value),
        'private_lens_content'
      )
    }
    return value
  })
  return digest(encoded)
}

export function exportLens(
  lib: LensLibrary,
  options: Pick<LensRequest, 'includeRules' | 'includeHistory' | 'includeUserNotes'> = {}
) {
  const { includeRules, includeHistory, includeUserNotes } = options
  const redact = (p: LensPage) => ({
    ...p,
    body: includeUserNotes ? p.body : omitUserSections(p.body),
    revision: includeHistory ? p.revision : 1
  })
  const pages = lib.pages
    .filter((p) => !p.restricted && (!p.archived || includeHistory))
    .map(redact)
  const ids = new Set(pages.map((p) => p.id))
  const revisions = includeHistory
    ? lib.revisions.filter((p) => ids.has(p.id)).map(redact)
    : undefined
  const refs = new Set([...pages, ...(revisions ?? [])].flatMap((p) => citationRefs(p.body)))
  const citations = lib.citations
    .filter((c) => refs.has(c.id))
    .map((c) => ({ ...c, pageIds: c.pageIds.filter((id) => ids.has(id)) }))
  const checks = lib.checks.filter((c) => ids.has(c.pageId))
  const evolution = includeHistory
    ? lib.evolution
        .filter((e) => ids.has(e.pageId))
        .map((e) => ({
          ...e,
          summary: includeUserNotes ? e.summary : '',
          prediction: includeUserNotes ? e.prediction : undefined,
          citationIds: e.citationIds.filter((id) => refs.has(id))
        }))
    : undefined
  const payload = envelope.shape.payload.parse({
    pages,
    citations,
    checks,
    revisions,
    evolution,
    rules: includeRules ? lib.rules : undefined
  })
  const text = JSON.stringify({ format: 'loupist.lens.v1', sha256: validate(payload), payload })
  requireThat(Buffer.byteLength(text) <= maxBytes, 'frame_too_large')
  return text
}

export function importLens(lib: LensLibrary, text: string, desktop: boolean, previewOnly = false) {
  requireThat(Buffer.byteLength(text) <= maxBytes, 'frame_too_large')
  const parsed = envelope.safeParse(parseBundleJson(text))
  requireThat(parsed.success && JSON.stringify(parsed.data) === text.trim(), invalid)
  const { payload, sha256 } = parsed.data
  requireThat(validate(payload) === sha256, invalid)
  if (lib.receipts.includes(sha256)) {
    return { imported: false }
  }
  const { pages, checks, citations, revisions, evolution, rules } = payload
  function fresh(destination: { id: string }[], incoming: { id: string }[]) {
    const existing = new Set(destination.map((record) => record.id))
    requireThat(!incoming.some((record) => existing.has(record.id)), 'conflict')
  }
  fresh([...lib.pages, ...lib.revisions], pages)
  fresh(lib.citations, citations)
  fresh(lib.checks, checks)
  fresh(lib.evolution, evolution ?? [])
  if (rules) {
    requireThat(desktop && !lib.rules.body && !lib.rules.revision, 'denied')
  }
  if (previewOnly) {
    return { preview: true }
  }
  if (rules) {
    lib.rules = { body: rules.body, enabled: false, revision: 1 }
  }
  const foreign = (p: LensPage): LensPage => ({ ...p, restricted: true, updatedBy: 'import' })
  lib.pages.push(...pages.map(foreign))
  lib.revisions.push(...(revisions ?? pages).map(foreign))
  for (const item of citations) {
    lib.citations.push({ ...item, origin: 'imported_bundle' })
  }
  for (const item of checks) {
    lib.checks.push({ ...item, enabled: false, createdBy: 'import' })
  }
  for (const item of evolution ?? []) {
    lib.evolution.push({ ...item, author: 'import' })
  }
  lib.receipts.push(sha256)
  return { imported: true, pages: pages.length, checks: checks.length }
}
