import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { DatabaseSync } from 'node:sqlite'
import { citationId } from '../../../shared/loupist/lens-page'
import type { LensRequest } from '../../../shared/loupist/lens-request'
import {
  checkDefinition,
  lensCheck,
  type WorldBindingPort
} from '../../../shared/loupist/lens-wiki'
import { compareDecimals } from '../../../shared/loupist/decimal-check'
import { isLensLookup } from '../context/knowledge-access-policy'
import { requireThat } from '../contract'
import { WorldBindingAdapter } from '../knowledge/world-binding-adapter'
import { archivePage, resolveSuggestion } from './authoring'
import { handleComparison } from './compare'
import { evaluateCheck, evaluateChecks } from './checks'
import { exportLens, importLens } from './exchange'
import { addEvolution, readForecasts, visibleEvolution } from './forecasts'
import { citationForPage, citationRefs } from './guards'
import { reviewLensChange, pageHistory, suggestionPreviews } from './agent-review'
import { lensRoot } from './files'
import { listPages, rebuildIndex } from './index'
import { authorizedPages } from './access'
import type { LensSource } from './source'
import { isReservedLensId } from '../../../shared/loupist/lens-id'
import { pickDraft, author, evidence, handleRules } from './page-input'
import { lensExists, readLensSnapshot, readRules, withLens, type LensLibrary } from './store'

export type LensWork = {
  scopeKey: string
  actor: 'agent' | 'user'
  passive?: true
  request:
    | LensRequest
    | { action: 'worldCommit'; collectTriggers?: true | { pageId: string; id: string } }
    | { action: 'hasContent' }
    | { action: 'hasEnabledChecks' }
    | { action: 'activeRules' }
  review?: 'preview' | { approved: string }
  instructed?: boolean
  source?: LensSource
  world?: ReturnType<WorldBindingAdapter['toSnapshot']>
}

function runRequest(
  lib: LensLibrary,
  db: DatabaseSync,
  work: LensWork,
  world: WorldBindingPort,
  redirects: Map<string, string>
) {
  const { request, actor } = work
  const desktop = actor === 'user'
  const readOnly = new Set(redirects.values())
  const pages = lib.pages.filter((p) =>
    isReservedLensId(p.id) ? desktop && readOnly.has(p.id) : desktop || !p.restricted
  )
  const visible = new Set(pages.map((p) => p.id))
  const checks = lib.checks.filter((c) => visible.has(c.pageId))
  if (request.action === 'worldCommit') {
    const active = new Set(pages.filter((p) => !p.archived).map((p) => p.id))
    const publicPages = new Set(
      pages
        .filter((p) => !p.restricted && p.updatedBy !== 'import' && !isReservedLensId(p.id))
        .map((p) => p.id)
    )
    const selected = request.collectTriggers === true ? undefined : request.collectTriggers
    const enabled = checks.filter((c) => c.enabled && active.has(c.pageId))
    const targets = selected
      ? enabled.filter(
          (c) =>
            desktop &&
            c.pageId === selected.pageId &&
            c.id === selected.id &&
            c.createdBy === 'user' &&
            publicPages.has(c.pageId) &&
            evaluateCheck(c, world).save
        )
      : enabled
    const triggered: { id: string; createdAt: string }[] = []
    const alert = evaluateChecks(db, targets, world, true, (check) => {
      if (desktop && request.collectTriggers && publicPages.has(check.pageId)) {
        triggered.push({ id: check.id, createdAt: check.createdAt })
      }
    }).some((r) => r.fresh)
    return request.collectTriggers ? { alert, triggered } : alert
  }
  if (
    request.action === 'activeRules' ||
    request.action === 'hasContent' ||
    request.action === 'hasEnabledChecks'
  ) {
    throw new Error('invalid')
  }
  const { action, input, id: requested, expectedRevision } = request
  requireThat(
    desktop ||
      input?.userInstructed !== true ||
      work.instructed ||
      (work.review && (action === 'rules.toggle' || action === 'rules.set')),
    'user_instruction_required'
  )
  const id = requested && (redirects.get(requested) ?? requested)
  const head = pages.find((p) => p.id === id)
  const active = pages.filter((p) => !p.archived)
  const activeIds = new Set(active.map((p) => p.id))
  const selectedChecks = id
    ? checks.filter((c) => c.pageId === id)
    : checks.filter((c) => activeIds.has(c.pageId))
  const approval = reviewLensChange(lib, work, request, pages)
  if (approval && approval !== 'approved') {
    return approval
  }
  const approved = approval === 'approved'
  switch (action) {
    case 'status':
      return {
        pages: active.length,
        checks: selectedChecks.length,
        rulesEnabled: lib.rules.enabled
      }
    case 'list':
    case 'search':
    case 'backlinks':
      return listPages(db, request, active, head, desktop ? lib.suggestions : undefined)
    case 'page.show': {
      requireThat(head, 'page_not_found')
      const page = { ...head, ...pickDraft(head, desktop) }
      const refs = new Set(citationRefs(page.body))
      const citations = lib.citations
        .filter((c) => citationForPage(c, page.id) && (desktop || refs.has(c.id)))
        .map((c) =>
          desktop ? c : { ...c, pageIds: [page.id], quote: evidence(c.quote), untrusted: true }
        )
      const content = { page, citations, evolution: visibleEvolution(lib, head, desktop) }
      if (input?.excerptOnly === true) {
        return content
      }
      const bindings = [...page.entities, ...page.peers].map((ref) => {
        const binding = world.resolveEntity(ref)
        return { key: ref.key, ...(desktop ? binding : { status: binding.status }) }
      })
      return {
        ...content,
        ...(desktop && { readOnly: readOnly.has(page.id) }),
        bindings,
        checks: selectedChecks,
        readings: evaluateChecks(db, selectedChecks, world, false),
        ...(request.includeHistory && { revisions: pageHistory(lib, request, head, desktop) })
      }
    }
    case 'page.create':
      return author(lib, request, actor)
    case 'page.patch':
      requireThat(head && !readOnly.has(head.id), 'page_not_found')
      return author(lib, request, actor, head)
    case 'page.archive':
      requireThat(
        head && !readOnly.has(head.id) && expectedRevision !== undefined,
        'page_not_found'
      )
      return archivePage(lib, head.id, expectedRevision, actor, approved)
    case 'forecast.history':
      requireThat(head, 'page_not_found')
      return readForecasts(lib, head, desktop, request)
    case 'evolution.add': {
      requireThat(head && !head.archived && !readOnly.has(head.id), 'page_not_found')
      return addEvolution(lib, head, actor, input, approved)
    }
    case 'suggestion.list': {
      return suggestionPreviews(lib, request, pages, desktop, id)
    }
    case 'suggestion.resolve':
      requireThat(id && expectedRevision !== undefined, 'denied')
      return resolveSuggestion(lib, id, z.boolean().parse(input?.accept), expectedRevision)
    case 'rules.get':
    case 'rules.toggle':
    case 'rules.set':
      const result = handleRules(lib, request, desktop)
      return desktop || result.enabled ? result : { enabled: false, revision: result.revision }
    case 'check.list':
      return selectedChecks
    case 'check.upsert': {
      requireThat(head && !head.archived && !readOnly.has(head.id), 'page_not_found')
      const definition = checkDefinition.parse(input)
      const previous = lib.checks.find((c) => c.id === definition.id)
      requireThat(!previous || previous.pageId === id, 'denied')
      const predicate = definition.triggerWhen
      requireThat(
        predicate.op !== 'between' || compareDecimals(predicate.min, predicate.max) <= 0n,
        'invalid_range'
      )
      const sameCheck =
        previous &&
        isDeepStrictEqual(previous.target, definition.target) &&
        isDeepStrictEqual(previous.triggerWhen, definition.triggerWhen)
      const item = lensCheck.parse({
        ...definition,
        pageId: id,
        ...(sameCheck && { lastSnapshot: previous.lastSnapshot }),
        createdAt: sameCheck ? previous.createdAt : new Date().toISOString(),
        createdBy: previous?.createdBy ?? actor
      })
      lib.checks = lib.checks.filter((c) => c.id !== item.id)
      lib.checks.push(item)
      db.exec('CREATE TABLE IF NOT EXISTS lens_alerts(id TEXT PRIMARY KEY,state TEXT NOT NULL)')
      db.prepare('DELETE FROM lens_alerts WHERE id=?').run(item.id)
      const [reading] = evaluateChecks(db, [item], world, true)
      return { check: item, reading, lensAlert: reading.fresh }
    }
    case 'check.remove': {
      const check = checks.find((c) => c.id === citationId.parse(id))
      requireThat(check && !readOnly.has(check.pageId), 'denied')
      lib.checks = lib.checks.filter((c) => c.id !== id)
      return { removed: true }
    }
    case 'check.evaluate': {
      const results = evaluateChecks(db, selectedChecks, world, false)
      if (desktop && input?.alertsOnly === true) {
        return [...new Set(results.flatMap((r, i) => (r.alert ? [selectedChecks[i].pageId] : [])))]
      }
      return results
    }
    case 'compare':
      return handleComparison(request, desktop, head, selectedChecks, world)
    case 'export':
      requireThat(
        desktop || (!request.includeUserNotes && !request.includeHistory && !request.includeRules),
        'denied'
      )
      return { bundle: exportLens(lib, request) }
    case 'import':
      requireThat(request.bundle, 'invalid')
      requireThat(desktop || input?.previewOnly !== true, 'denied')
      return importLens(lib, request.bundle, desktop, input?.previewOnly === true)
    case 'world.export':
    case 'world.import':
    case 'world.imports':
      throw new Error('invalid_lens_request')
  }
}

type LensResult = ReturnType<typeof runRequest> | string | undefined

export function runLens(directory: string, work: LensWork, live: () => void): LensResult {
  live()
  requireThat(/^[a-f0-9]{64}$/.test(work.scopeKey), 'denied')
  const root = join(directory, 'loupist', 'lens', work.scopeKey)
  const action = work.request.action
  if (action === 'status' && !lensRoot(root, false)) {
    return { pages: 0, checks: 0, rulesEnabled: false }
  }
  if (action === 'activeRules') {
    const rules = readRules(root)
    return rules?.enabled ? rules.body : undefined
  }
  if (action === 'hasContent' || action === 'hasEnabledChecks') {
    return lensExists(root, action)
  }
  const world = new WorldBindingAdapter(...(work.world ?? [[]]))
  try {
    const run = (lib: LensLibrary, db: DatabaseSync) => {
      const aliases =
        work.actor === 'user' && action !== 'worldCommit' && work.source?.scopeKey === work.scopeKey
          ? authorizedPages(join(directory, 'loupist', 'knowledge-v1.sqlite'), lib, work.source)
          : undefined
      const result = runRequest(lib, db, work, world, aliases ?? new Map())
      // The desktop transfers the codec's size-checked string without another JSON encoding.
      if (action !== 'export' || work.actor !== 'user') {
        requireThat(Buffer.byteLength(JSON.stringify(result)) <= 8 * 1024 * 1024, 'frame_too_large')
      }
      return action === 'status' &&
        work.actor === 'user' &&
        lib.access &&
        !aliases &&
        result &&
        typeof result === 'object'
        ? { ...result, recoveryRequired: true }
        : result
    }
    const lookup = work.actor === 'agent' && isLensLookup(work.request)
    requireThat(!work.passive || lookup, 'denied')
    if (lookup && (work.passive || !lensRoot(root, false))) {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
      const db = new DatabaseSync(':memory:')
      try {
        const library = readLensSnapshot(root)
        if (action === 'search' || action === 'backlinks') {
          rebuildIndex(db, library)
        }
        return run(library, db)
      } finally {
        db.close()
      }
    }
    return withLens(root, run, live)
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      throw new Error(action === 'import' ? 'invalid_lens_bundle' : 'invalid_lens_request')
    }
    throw error
  }
}
