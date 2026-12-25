import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { DatabaseSync } from 'node:sqlite'
import { citationId, type LensPage } from '../../../shared/loupist/lens-page'
import { comparisonInput } from '../../../shared/loupist/lens-request'
import {
  checkDefinition,
  comparisonPeers,
  lensCheck,
  type WorldBindingPort
} from '../../../shared/loupist/lens-wiki'
import { compareDecimals } from '../../../shared/loupist/decimal-check'
import { requireThat } from '../contract'
import { reviewMetadata } from '../curation/provenance'
import { recallIssues } from '../curation/hygiene'
import { curate, lintPages } from './curation'
import { archivePage, resolveSuggestion } from './authoring'
import { handleComparison } from './compare'
import { evaluateCheck, evaluateChecks } from './checks'
import { exportLens, importLens } from './exchange'
import { addEvolution, readForecasts, visibleEvolution } from './forecasts'
import { citationForPage, citationRefs } from './guards'
import { pageHistory, suggestionPreviews } from './agent-review'
import { listPages } from './index'
import { isReservedLensId } from '../../../shared/loupist/lens-id'
import { pickDraft, author, evidence, handleRules } from './page-input'
import type { LensLibrary } from './store'

import type { LensWork } from './worker'

function pageEntities(page: LensPage) {
  return page.entities.length || page.kind !== 'entity'
    ? page.entities
    : [{ key: page.id, name: page.title, aliases: page.aliases.slice(0, 64) }]
}
export function runRequest(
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
  const batch = request.action === 'worldCommit' ? request.pageIds : undefined
  const checks = lib.checks.filter(
    (c) => visible.has(c.pageId) && (!batch || batch.includes(c.pageId))
  )
  if (work.bindingRefsOnly || work.expectedGeneration !== undefined) {
    const id = 'id' in request && request.id ? (redirects.get(request.id) ?? request.id) : undefined
    const head = pages.find((p) => p.id === id)
    const selected = id
      ? checks.filter((c) => c.pageId === id)
      : checks.filter((c) => c.enabled || request.action !== 'worldCommit')
    const refs = comparisonPeers(
      head ? { entities: pageEntities(head), peers: head.peers } : { entities: [], peers: [] },
      selected
    )
    if (request.action === 'compare') {
      for (const ref of comparisonInput.parse(request.input ?? {}).peers ?? []) {
        refs.set(JSON.stringify(ref), ref)
      }
    }
    if (request.action === 'check.upsert') {
      const { target } = checkDefinition.parse(request.input)
      for (const ref of target.kind === 'metric'
        ? [target.entity]
        : [target.left.entity, target.right.entity]) {
        refs.set(JSON.stringify(ref), ref)
      }
    }
    const current = [...refs.values()]
    if (work.bindingRefsOnly) {
      return { refs: current, generation: lib.generation }
    }
    // Manifest generation tracks format upgrades, so also fence edits to the binding inputs.
    requireThat(
      lib.generation === work.expectedGeneration && isDeepStrictEqual(current, work.expectedRefs),
      'lens_bindings_changed'
    )
  }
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
    throw new LoupistDomainError('invalid')
  }
  const { action, input, id: requested, expectedRevision } = request
  const direct = work.direct === true && !work.passive
  const id = requested && (redirects.get(requested) ?? requested)
  const head = pages.find((p) => p.id === id)
  const active = pages.filter((p) => !p.archived)
  const activeIds = new Set(active.map((p) => p.id))
  const selectedChecks = id
    ? checks.filter((c) => c.pageId === id)
    : checks.filter((c) => activeIds.has(c.pageId))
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
        if (input.recall === true && !desktop) {
          return { ...content, issues: recallIssues(active, page, content.evolution) }
        }
        return content
      }
      const bindings = [...pageEntities(page), ...page.peers].map((ref) => {
        const binding = world.resolveEntity(ref)
        return { key: ref.key, ...(desktop ? binding : { status: binding.status }) }
      })
      return {
        ...content,
        worldBindingStatus: work.worldBindingStatus ?? { status: 'ok' as const },
        ...(desktop && { readOnly: readOnly.has(page.id) }),
        bindings,
        checks: selectedChecks,
        readings: evaluateChecks(db, selectedChecks, world, false),
        ...((request.includeHistory || request.historyRevision) && {
          revisions: pageHistory(lib, request, head, desktop),
          historyCount: lib.revisions.filter(
            (row) => row.id === head.id && (desktop || !row.restricted)
          ).length
        })
      }
    }
    case 'lint':
      return lintPages(lib, active, work.identityReviews)
    case 'page.merge':
    case 'page.split':
    case 'page.undo':
    case 'tx.undo':
      requireThat(desktop || direct, 'denied')
      return curate(lib, request, actor, work.identityReviews, readOnly)
    case 'page.create':
      return author(lib, request, actor, direct, undefined, work.identityReviews)
    case 'page.patch':
      requireThat(head && !readOnly.has(head.id), 'page_not_found')
      return author(lib, request, actor, direct, head, work.identityReviews)
    case 'page.archive':
      requireThat(
        head && !readOnly.has(head.id) && expectedRevision !== undefined,
        'page_not_found'
      )
      return archivePage(lib, head.id, expectedRevision, actor, direct)
    case 'forecast.history':
      requireThat(head, 'page_not_found')
      return readForecasts(lib, head, desktop, request)
    case 'evolution.add': {
      requireThat(head && !head.archived && !readOnly.has(head.id), 'page_not_found')
      return addEvolution(lib, head, actor, input, direct)
    }
    case 'suggestion.list': {
      return suggestionPreviews(lib, request, pages, desktop, id)
    }
    case 'suggestion.resolve': {
      requireThat(id && expectedRevision !== undefined, 'denied')
      const item = lib.suggestions.find((s) => s.id === id)
      requireThat(
        desktop || (item && activeIds.has(item.pageId) && !reviewMetadata(lib, item)),
        'denied'
      )
      return resolveSuggestion(lib, id, z.boolean().parse(input?.accept), expectedRevision)
    }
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
      return {
        check: item,
        reading,
        lensAlert: reading.fresh,
        worldBindingStatus: work.worldBindingStatus
      }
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
      return results.map((row) => ({ ...row, worldBindingStatus: work.worldBindingStatus }))
    }
    case 'compare': {
      const comparison = handleComparison(request, desktop, head, selectedChecks, world)
      return Array.isArray(comparison)
        ? comparison.map((row) => ({ ...row, worldBindingStatus: work.worldBindingStatus }))
        : { ...comparison, worldBindingStatus: work.worldBindingStatus }
    }
    case 'export':
      requireThat(
        desktop || (!request.includeUserNotes && !request.includeHistory && !request.includeRules),
        'denied'
      )
      return { bundle: exportLens(lib, request) }
    case 'import':
      requireThat(request.bundle, 'invalid')
      return importLens(lib, request.bundle, desktop, input?.previewOnly === true)
    case 'world.export':
    case 'world.import':
    case 'world.imports':
      throw new LoupistDomainError('invalid_lens_request')
  }
}
