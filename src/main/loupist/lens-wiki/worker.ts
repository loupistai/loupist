import { maintenance, type Maintenance } from '../curation/maintenance'
import type { LensRequest } from '../../../shared/loupist/lens-request'
import type { EntityRef, WorldBindingStatus } from '../../../shared/loupist/lens-wiki'
import { runRequest } from './requests'
import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { join } from 'node:path'
import { z } from 'zod'
import type { DatabaseSync } from 'node:sqlite'
import { isLensLookup, lensWriteAction } from '../context/knowledge-access-policy'
import { requireThat } from '../contract'
import { WorldBindingAdapter, type IdentityReviews } from '../knowledge/world-binding-adapter'
import { lensRoot } from './files'
import { authorizedPages } from './access'
import type { LensSource } from './source'
import { lensExists, readLens, readRules, writeLens, type LensLibrary } from './store'

export type LensWork = {
  maintenance?: Maintenance
  identityReviews?: IdentityReviews
  scopeKey: string
  actor: 'agent' | 'user'
  passive?: true
  request:
    | LensRequest
    | {
        action: 'worldCommit'
        pageIds?: string[]
        collectTriggers?: true | { pageId: string; id: string }
      }
    | { action: 'hasContent' }
    | { action: 'hasEnabledChecks' }
    | { action: 'activeRules' }
  direct?: boolean
  source?: LensSource
  bindingRefsOnly?: true
  expectedGeneration?: number
  expectedRefs?: EntityRef[]
  legacyHistory?: boolean
  worldBindingStatus?: WorldBindingStatus
  world?: ReturnType<WorldBindingAdapter['toSnapshot']>
}

type LensResult =
  | ReturnType<typeof maintenance>
  | ReturnType<typeof runRequest>
  | string
  | undefined

const frameBytes = 8 * 1024 * 1024
function measureFrame(value: unknown) {
  let remaining = frameBytes
  function count(item: unknown) {
    if (typeof item === 'string') {
      remaining -= 2 + Buffer.byteLength(item)
      for (const match of item.matchAll(/[\p{Cc}"\\]/gu)) {
        if (match[0].charCodeAt(0) >= 127) {
          continue
        }
        remaining -= '\b\t\n\f\r"\\'.includes(match[0]) ? 1 : 5
      }
    } else if (Array.isArray(item)) {
      remaining -= 2 + Math.max(0, item.length - 1)
      for (const child of item) {
        count(child)
      }
    } else if (item && typeof item === 'object') {
      remaining -= 2
      let first = true
      for (const [name, child] of Object.entries(item)) {
        if (child === undefined) {
          continue
        }
        remaining -= first ? 1 : 2
        first = false
        count(name)
        count(child)
      }
    } else {
      remaining -= String(item ?? null).length
    }
    requireThat(remaining >= 0, 'frame_too_large')
  }
  count(value)
  return frameBytes - remaining
}

export function runLens(directory: string, work: LensWork, live: () => void): LensResult {
  live()
  requireThat(/^[a-f0-9]{64}$/.test(work.scopeKey), 'denied')
  const root = join(directory, 'loupist', 'lens', work.scopeKey)
  if (work.maintenance) {
    requireThat(work.actor === 'user' && !work.passive, 'denied')
    return maintenance(root, work.maintenance, live)
  }
  const { request } = work
  const { action } = request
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
  if (action !== 'worldCommit' && work.actor !== 'user' && (work.direct !== true || work.passive)) {
    requireThat(lensWriteAction(request) !== 'source-update', 'denied')
  }
  const world = new WorldBindingAdapter(work.world?.[0] ?? [], [], work.identityReviews)
  try {
    const run = (lib: LensLibrary, db: DatabaseSync) => {
      const aliases =
        work.actor === 'user' && action !== 'worldCommit' && work.source?.scopeKey === work.scopeKey
          ? authorizedPages(join(directory, 'loupist', 'knowledge-v1.sqlite'), lib, work.source)
          : undefined
      const redirects = aliases ?? new Map()
      const result = runRequest(lib, db, work, world, redirects)
      if (
        action === 'search' &&
        work.passive &&
        work.actor === 'agent' &&
        request.input?.recall === true &&
        request.input.excerpts === true &&
        Array.isArray(result) &&
        result.length <= 8
      ) {
        let budget = frameBytes - measureFrame(result)
        for (const match of result.slice(0, 4)) {
          live()
          requireThat(
            typeof match === 'object' && match && 'id' in match && typeof match.id === 'string',
            'invalid_result'
          )
          const excerpt = runRequest(
            lib,
            db,
            {
              ...work,
              request: {
                action: 'page.show',
                id: match.id,
                input: { excerptOnly: true, recall: true }
              }
            },
            world,
            redirects
          )
          try {
            budget -= measureFrame(excerpt) + Buffer.byteLength(',"excerpt":')
          } catch (error) {
            if (!(error instanceof LoupistDomainError && error.code === 'frame_too_large')) {
              throw error
            }
            break
          }
          if (budget < 0) {
            break
          }
          Object.assign(match, { excerpt })
        }
        live()
        return result
      }
      // Export is already encoded and size-checked by its codec.
      if (action !== 'export') {
        if (
          work.actor === 'agent' &&
          action === 'page.show' &&
          request.historyBodies &&
          request.includeHistory &&
          result &&
          typeof result === 'object' &&
          'revisions' in result &&
          result.revisions
        ) {
          let budget = frameBytes - measureFrame({ ...result, revisions: [] })
          let n = 0
          for (const row of result.revisions) {
            budget -= measureFrame(row) + (n ? 1 : 0)
            if (budget < 0) {
              break
            }
            n++
          }
          requireThat(n > 0 || !result.revisions.length, 'frame_too_large')
          result.revisions.splice(n)
          return result
        }
        const used = measureFrame(result)
        // The unpaged desktop reader expects complete revisions in chronological order.
        if (
          work.legacyHistory &&
          work.actor === 'user' &&
          action === 'page.show' &&
          result &&
          typeof result === 'object' &&
          'page' in result &&
          'revisions' in result &&
          result.revisions
        ) {
          const oldest = result.revisions.at(-1)?.revision
          const recent: LensLibrary['revisions'] = []
          let budget = frameBytes - used - 32
          for (let i = lib.revisions.length - 1; i >= 0 && oldest !== undefined; i--) {
            const row = lib.revisions[i]
            if (row.id !== result.page.id) {
              continue
            }
            if (row.revision < oldest) {
              break
            }
            budget -= measureFrame(row) + 1
            if (budget < 0) {
              break
            }
            recent.unshift(row)
          }
          return { ...result, revisionMetadata: result.revisions, revisions: recent }
        }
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
    if (work.bindingRefsOnly || isLensLookup(request) || action === 'export') {
      const history =
        !work.bindingRefsOnly &&
        action === 'page.show' &&
        (request.includeHistory || request.historyRevision)
          ? (request.id ?? true)
          : action === 'export' && !!request.includeHistory
      return readLens(root, run, {
        history,
        search: action === 'search' || action === 'backlinks',
        passive: !!work.passive
      })
    }
    return writeLens(root, run, live)
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      throw new LoupistDomainError(
        action === 'import' ? 'invalid_lens_bundle' : 'invalid_lens_request'
      )
    }
    throw error
  }
}
