import { evidenceFingerprint } from './provenance'
import { hasDueForecast } from '../../../shared/loupist/forecast-history'
import type { HealthSignal, SignalKind } from '../../../shared/loupist/curation-signals'
import { isReservedLensId } from '../../../shared/loupist/lens-id'
import type { EvolutionEntry, LensPage } from '../../../shared/loupist/lens-page'
import { omitUserSections, restoreUserSections } from '../lens-wiki/markdown'
import { linkKey, linkTitles } from '../lens-wiki/index'
import { visibleEvolution } from '../lens-wiki/forecasts'
import type { LensLibrary } from '../lens-wiki/store'
import { lintPages } from '../lens-wiki/curation'
import { publish } from '../lens-wiki/authoring'
import { requireThat } from '../contract'
import { matchIdentity, type IdentityReviews } from '../knowledge/world-binding-adapter'

const links = /\[\[([^\]#|\n]{1,512})(?:[#|][^\]\n]*)?\]\]/g
export function eligible(page: LensPage) {
  return (
    !page.archived && !page.restricted && page.updatedBy !== 'import' && !isReservedLensId(page.id)
  )
}
export function recallIssues(pages: LensPage[], page: LensPage, history: EvolutionEntry[]) {
  const issues: SignalKind[] = []
  if (hasDueForecast(history, Date.now())) {
    issues.push('forecast_due')
  }
  if (page.body.length > 12000) {
    issues.push('long_page')
  }
  if (pages.length <= 4096 && page.body.includes('[[')) {
    const ids = new Set(pages.map((p) => p.id))
    let checked = 0
    for (const [, target] of page.body.slice(0, 8192).matchAll(links)) {
      if (checked++ >= 32) {
        break
      }
      if (target.includes('/') && !ids.has(target)) {
        issues.push('broken_link')
        break
      }
    }
  }
  return issues
}

function redirect(lib: LensLibrary, page: LensPage) {
  if (page.updatedBy !== 'agent' || !eligible(page) || page.kind === 'method') {
    return
  }
  const body = omitUserSections(page.body)
  if (
    body.includes('`') ||
    body.includes('\\') ||
    body.includes('~~~') ||
    body.includes('<!--') ||
    !body.includes('[[')
  ) {
    return
  }
  for (const old of lib.pages) {
    if (!old.archived || old.restricted || !body.includes(`[[${old.id}]]`)) {
      continue
    }
    const target = /^\[\[([^\]\n]+)\]\]$/.exec(omitUserSections(old.body).trim())?.[1]
    if (!target || page.id === target || !lib.pages.some((p) => p.id === target && eligible(p))) {
      continue
    }
    const proven = lib.receipts.some((r) => {
      if (!r.startsWith('tx1:')) {
        return false
      }
      const tx: unknown = JSON.parse(r.slice(4))
      if (!tx || typeof tx !== 'object' || !('pages' in tx) || !Array.isArray(tx.pages)) {
        return false
      }
      return (
        tx.pages.length === 2 &&
        tx.pages[0]?.id === target &&
        tx.pages[1]?.id === old.id &&
        tx.pages[1]?.after === old.revision
      )
    })
    if (proven) {
      return { id: page.id, revision: page.revision, from: old.id, to: target }
    }
  }
  return undefined
}

export type Redirect = NonNullable<ReturnType<typeof redirect>>
export function repair(lib: LensLibrary, change: Redirect) {
  const page = lib.pages.find((p) => p.id === change.id)
  requireThat(page && JSON.stringify(redirect(lib, page)) === JSON.stringify(change), 'stale')
  const body = omitUserSections(page.body).replaceAll(`[[${change.from}]]`, `[[${change.to}]]`)
  publish(
    lib,
    {
      ...page,
      body: restoreUserSections(page.body, body),
      revision: page.revision + 1,
      updatedAt: new Date().toISOString()
    },
    [],
    'Link redirect',
    false
  )
  return true
}

export function hygiene(
  lib: LensLibrary,
  cursor: number,
  priority: string[],
  reviews?: IdentityReviews
) {
  const pages = lib.pages.filter(eligible)
  const selected = pages.slice(cursor, cursor + 5)
  const first = pages.find((p) => priority.includes(p.id))
  if (first) {
    if (selected.includes(first)) {
      selected.splice(selected.indexOf(first), 1)
    }
    selected.unshift(first)
    selected.length = Math.min(selected.length, 5)
  }
  const issues: HealthSignal[] = []
  const titles = linkTitles(pages)
  const inbound = new Set<string>()
  const bounded = pages.length <= 2048
  if (bounded) {
    for (const page of pages) {
      if (!page.body.includes('[[')) {
        continue
      }
      for (const [, link] of omitUserSections(page.body).matchAll(links)) {
        const ids = titles.get(linkKey(link))
        if (ids?.size === 1 && !ids.has(page.id)) {
          inbound.add([...ids][0])
        }
      }
    }
  }
  const uniqueEntityTitles = pages
    .slice(0, 2048)
    .filter(
      (p) => p.kind === 'entity' && p.title.length >= 4 && titles.get(linkKey(p.title))?.size === 1
    )
    .map((p) => ({ id: p.id, key: linkKey(p.title) }))
  const lint = lintPages(lib, pages, reviews, selected)
  let fix: Redirect | undefined
  const candidates = selected.map((page) => {
    const pageId = page.id
    const dismissed = (kind: 'split_proposal' | 'duplicate_merge', related?: string) => {
      const key = evidenceFingerprint({
        kind,
        pageId,
        revision: page.revision,
        related,
        evidence: []
      })
      return lib.receipts.includes(`permanent:${key}`) || lib.receipts.includes(`accepted:${key}`)
    }
    const add = (kind: SignalKind) => issues.push({ pageId, kind })
    const body = omitUserSections(page.body)
    for (const issue of lint.find((s) => s.id === pageId)?.issues ?? []) {
      if (issue === 'unresolved_link') {
        add('broken_link')
      } else if (
        (issue === 'long_page' && !dismissed('split_proposal')) ||
        issue === 'missing_citation'
      ) {
        add(issue)
      }
    }
    if (hasDueForecast(visibleEvolution(lib, page, false), Date.now())) {
      add('forecast_due')
    }
    if (bounded && pages.length > 1 && !inbound.has(page.id) && !body.includes('[[')) {
      add('orphan')
    }
    if (
      Date.now() - Date.parse(page.updatedAt) > 30 * 86400000 &&
      /(?:\b(?:today|yesterday|last week|this quarter|currently|aujourd[’']hui|ayer|heute)\b|오늘|현재|이번 분기|今日|昨日|上周|目前)/iu.test(
        body
      )
    ) {
      add('relative_date')
    }
    const prose = linkKey(body.replace(links, ''))
    if (uniqueEntityTitles.some((e) => e.id !== pageId && prose.includes(e.key))) {
      add('unlinked_mention')
    }
    fix ??= redirect(lib, page)
    const other =
      page.kind === 'entity' &&
      lint.some((i) => i.id === pageId && i.issues.includes('duplicate_entity'))
        ? pages.find(
            (p) =>
              p !== page &&
              p.kind === 'entity' &&
              matchIdentity(
                p.entities[0] ?? { key: p.id, name: p.title },
                page.entities[0] ?? { key: page.id, name: page.title },
                reviews
              )
          )?.id
        : undefined
    const duplicate = other && !dismissed('duplicate_merge', other) ? other : undefined
    if (duplicate) {
      add('duplicate_page')
    }
    return {
      pageId,
      duplicate,
      pending: lib.suggestions.some((s) => s.pageId === pageId),
      revision: page.revision,
      updatedAt: page.updatedAt,
      ref:
        page.entities[0] ??
        (page.kind === 'entity'
          ? { key: page.id, name: page.title, aliases: page.aliases }
          : undefined)
    }
  })
  return {
    issues,
    candidates,
    fix,
    next: cursor + 5 >= pages.length ? 0 : cursor + 5,
    pending: lib.suggestions.length
  }
}
