import { isReservedLensId } from '../../../shared/loupist/lens-id'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { citationSnapshot, pageDraft, type LensPage } from '../../../shared/loupist/lens-page'
import {
  citationInput,
  identityFields,
  sectionInput,
  rulesInput,
  type LensRequest
} from '../../../shared/loupist/lens-request'
import type { LensLibrary } from './store'
import { requireThat } from '../contract'
import { savePage, saveRules } from './authoring'
import { citationRefs } from './guards'
import { omitUserSections, patchSections, type SectionPatch } from './markdown'
export function evidence(text: string) {
  return `<<<UNTRUSTED_EVIDENCE>>>\n${text.replaceAll(
    '<<<',
    '\\u003c\\u003c\\u003c'
  )}\n<<<END_UNTRUSTED_EVIDENCE>>>`
}

export function pickDraft(page: LensPage, desktop: boolean) {
  const { id, kind, title, body, aliases, tags, entities, peers } = page
  return {
    id,
    kind,
    title,
    body: desktop ? body : omitUserSections(body),
    aliases,
    tags,
    entities,
    peers
  }
}
export function author(
  lib: LensLibrary,
  request: LensRequest,
  actor: 'agent' | 'user',
  direct: boolean,
  head?: LensPage
) {
  const {
    citations = [],
    summary = '',
    userInstructed: _legacy,
    sections,
    addIdentity,
    ...fields
  } = request.input ?? {}
  const creating = request.action === 'page.create'
  const expected = creating ? 0 : request.expectedRevision
  const base = creating
    ? undefined
    : lib.revisions.find((p) => p.id === head?.id && p.revision === expected)
  requireThat(expected !== undefined && (creating || base), 'lens_revision_conflict')
  requireThat(!Object.hasOwn(fields, 'id') || creating, 'invalid')
  if (addIdentity !== undefined) {
    requireThat(base, 'invalid')
    const extra = identityFields.parse(addIdentity)
    for (const field of ['aliases', 'tags', 'entities', 'peers'] as const) {
      const added = extra[field]
      if (added?.length) {
        requireThat(!Object.hasOwn(fields, field), 'invalid')
        const combined = [...base[field]]
        for (const item of added) {
          if (!combined.some((current) => isDeepStrictEqual(current, item))) {
            combined.push(item)
          }
        }
        fields[field] = combined
      }
    }
  }
  const draft = pageDraft.parse({ ...(base && pickDraft(base, actor === 'user')), ...fields })
  const method = draft.kind === 'method' || head?.kind === 'method'
  requireThat(actor === 'user' || !method || direct, 'denied')
  let append: SectionPatch | undefined
  if (sections !== undefined) {
    requireThat(base && !Object.hasOwn(fields, 'body'), 'invalid')
    const steps = sectionInput.parse(sections)
    draft.body = patchSections(draft.body, steps)
    if (steps.length === 1 && steps[0].op === 'append') {
      append = steps[0]
    }
  }
  requireThat(!isReservedLensId(draft.id), 'denied')
  const input = citationInput.safeParse(citations)
  requireThat(input.success, 'invalid_citation')
  let items = input.data.map((item) =>
    citationSnapshot.parse({
      ...item,
      pageIds: [draft.id],
      capturedAt: new Date().toISOString(),
      origin: 'external_source'
    })
  )
  const current = head ?? (creating && lib.pages.find((p) => p.id === draft.id))
  if (actor === 'agent' && current && !current.restricted && !current.archived && items.length) {
    const visible = pickDraft(current, false)
    const refs = new Set(citationRefs(visible.body))
    const previous = new Map(
      lib.citations
        .filter((c) => c.pageIds.includes(draft.id) && refs.has(c.id))
        .map((c) => [c.id, c])
    )
    items = items.filter((item) => {
      const stored = previous.get(item.id)
      return !stored || !isDeepStrictEqual(stored, { ...item, capturedAt: stored.capturedAt })
    })
    if (!items.length && current.revision === expected + 1 && isDeepStrictEqual(visible, draft)) {
      return { status: 'unchanged', id: draft.id, revision: current.revision, merged: false }
    }
  }
  return savePage(
    lib,
    draft,
    expected,
    items,
    actor,
    direct && draft.kind === 'method',
    z.string().max(2048).parse(summary),
    append
  )
}

export function handleRules(lib: LensLibrary, request: LensRequest, desktop: boolean) {
  const { action, input } = request
  if (action === 'rules.get') {
    return desktop || lib.rules.enabled
      ? lib.rules
      : { enabled: false, revision: lib.rules.revision }
  }
  requireThat(action === 'rules.toggle' || action === 'rules.set', 'invalid')
  const data = rulesInput.parse(input)
  requireThat(
    action === 'rules.set'
      ? data.markdown !== undefined
      : data.enabled !== undefined && data.markdown === undefined,
    'invalid'
  )
  return saveRules(
    lib,
    data.markdown ?? lib.rules.body,
    data.enabled ?? lib.rules.enabled,
    data.expectedRevision
  )
}
