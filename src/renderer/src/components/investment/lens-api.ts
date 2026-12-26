import { loadCuration } from './LensCuration'
import { useInvestmentVisible } from './investment-visibility'
import { knowledgeAccessFailure } from './knowledge-access'
import { useCallback, useEffect, useEffectEvent, useReducer, useRef, useState } from 'react'
import { z } from 'zod'
import { forecastHistory } from '../../../../shared/loupist/forecast-history'
import {
  citationSnapshot,
  evolutionEntry,
  lensPage,
  lensRules,
  lensSuggestion
} from '../../../../shared/loupist/lens-page'
import {
  lensHistoryLimit,
  lensListLimit,
  type LensRequest
} from '../../../../shared/loupist/lens-request'
import { lensCheck, snapshot, worldBindingStatus } from '../../../../shared/loupist/lens-wiki'

export {
  citedSources,
  groupCitedSources,
  type GroupedCitedSource
} from '../../../../shared/loupist/lens-source-groups'

export type LensCall = (req: LensRequest) => Promise<unknown>

export function useLensCall(workspace: string): LensCall {
  return useCallback(
    async (lens) => {
      const api = window.api?.loupist
      if (!api?.lens) {
        throw new Error('unavailable')
      }
      return api.lens({ selector: `id:${workspace}`, lens })
    },
    [workspace]
  )
}

const summary = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  aliases: z.array(z.string()),
  suggested: z.boolean(),
  tags: z.array(z.string()),
  updatedAt: z.string(),
  revision: z.number()
})
const reading = z.object({
  id: z.string(),
  state: z.enum(['ok', 'triggered', 'contested', 'unbound', 'stale']),
  source: z.enum(['live', 'offline', 'none']),
  imported: z.boolean().optional(),
  snapshot: snapshot.optional(),
  alert: z.boolean(),
  fresh: z.boolean()
})
const bound = z.object({
  key: z.string(),
  status: z.enum(['bound', 'ambiguous', 'unbound']),
  localWorldId: z.string().optional(),
  displayLabel: z.string().optional(),
  chartSymbol: z.string().optional()
})
const revisionMetadata = z.object(lensPage.shape).pick({
  id: true,
  revision: true,
  updatedBy: true,
  updatedAt: true,
  title: true,
  archived: true
})
const detailSchema = z.object({
  page: lensPage,
  worldBindingStatus: worldBindingStatus.optional(),
  readOnly: z.boolean(),
  citations: z.array(citationSnapshot),
  evolution: z.array(evolutionEntry),
  bindings: z.array(bound),
  checks: z.array(lensCheck),
  readings: z.array(reading),
  revisionMetadata: z.array(revisionMetadata).optional(),
  historyCount: z.int().nonnegative().optional(),
  revisions: z.array(lensPage).default([])
})
export type LensDetail = z.infer<typeof detailSchema> & {
  forecasts?: ReturnType<typeof pageForecasts>
}
export type LensRow = z.infer<typeof summary>
export type LensLibraryPage = LensRow & {
  ambiguous: boolean
  preview: () => Promise<string>
}

export async function pageList(request: LensCall, query: LensRequest) {
  const rows: LensRow[] = []
  for (;;) {
    const batch = z
      .array(summary)
      .parse(await request({ ...query, offset: rows.length, limit: lensListLimit }))
    rows.push(...batch)
    if (batch.length < lensListLimit) {
      return rows
    }
  }
}

export async function loadLibrary(request: LensCall, workspace?: string) {
  const [pages, status, alerts, curation] = await Promise.all([
    pageList(request, { action: 'list' }),
    request({ action: 'status' }).then((r) =>
      z.object({ recoveryRequired: z.boolean().optional(), rulesEnabled: z.boolean() }).parse(r)
    ),
    request({ action: 'check.evaluate', input: { alertsOnly: true } })
      .then((r) => z.array(z.string()).parse(r))
      .catch(() => undefined),
    workspace
      ? loadCuration(workspace).catch(() => {
          console.warn('[Loupist] Review settings unavailable')
          return undefined
        })
      : undefined
  ])
  const attention = new Set([
    ...(alerts ?? []),
    ...(curation?.pages ?? []),
    ...pages.filter((p) => p.suggested).map((p) => p.id)
  ])
  pages.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const labels = indexLensPages(pages)
  const library = pages.map((page): LensLibraryPage => {
    // Each library refresh or revocation discards the rows and their in-flight previews.
    let pending: Promise<string> | undefined
    return {
      ...page,
      ambiguous: [page.title, ...page.aliases].some((name) => labels.get(wikiKey(name)) === null),
      preview: () => {
        pending ??= loadLensPreview(request, page.id).catch((error) => {
          pending = undefined
          throw error
        })
        return pending
      }
    }
  })
  return { pages: library, attention, curation, alertsUnavailable: !alerts, ...status }
}

function pageForecasts(entries: z.infer<typeof evolutionEntry>[]) {
  const data = forecastHistory(entries, Date.now(), entries.length)
  if (!data.recent?.length) {
    return
  }
  data.recent.sort(
    (a, b) =>
      Date.parse(b.review?.recordedAt ?? b.recordedAt) -
      Date.parse(a.review?.recordedAt ?? a.recordedAt)
  )
  return data
}

export async function loadPage(request: LensCall, id: string) {
  if (id === 'rules') {
    return { rules: lensRules.parse(await request({ action: 'rules.get' })) }
  }
  const detail = detailSchema.parse(await request({ action: 'page.show', id }))
  if (detail.worldBindingStatus?.status === 'degraded') {
    detail.bindings = detail.bindings.filter((binding) => binding.status !== 'unbound')
  }
  const forecasts = detail.page.kind === 'thesis' ? pageForecasts(detail.evolution) : undefined
  return { detail: { ...detail, forecasts } }
}
const historySchema = detailSchema.extend({
  revisions: z.array(revisionMetadata),
  historyCount: z.int().nonnegative()
})
export async function loadHistory(request: LensCall, id: string, offset: number) {
  const result = historySchema.parse(
    await request({
      action: 'page.show',
      id,
      includeHistory: true,
      offset,
      limit: lensHistoryLimit
    })
  )
  return { rows: result.revisionMetadata ?? result.revisions, count: result.historyCount }
}

export async function loadRevision(request: LensCall, id: string, historyRevision: number) {
  const { revisions } = detailSchema.parse(
    await request({ action: 'page.show', id, historyRevision })
  )
  const row = revisions.find((r) => r.id === id && r.revision === historyRevision)
  if (!row) {
    throw new Error('lens_revision_missing')
  }
  return row
}

export async function loadSuggestions(request: LensCall, id: string) {
  return z.array(lensSuggestion).parse(await request({ action: 'suggestion.list', id, limit: 1 }))
}

export function useLensRead<T>(
  key: string,
  version: number,
  load: () => Promise<T>,
  cancel?: () => void,
  retainPage = false
) {
  const [result, set] = useState<{ key: string; version: number; data?: T; error?: boolean }>()
  const read = useEffectEvent(load)
  const cancelPending = useEffectEvent(() => cancel?.())
  useEffect(() => {
    if (!key) {
      return
    }
    let active = true
    void read().then(
      (data) => {
        if (active) {
          set({ key, version, data })
        }
      },
      (reason: unknown) => {
        if (active) {
          const revoked = knowledgeAccessFailure(reason)
          if (revoked) {
            cancelPending()
          }
          set((previous) => ({
            key,
            version,
            error: true,
            data: !revoked && previous?.key === key ? previous.data : undefined
          }))
        }
      }
    )
    return () => {
      active = false
    }
  }, [key, version])
  if (key && retainPage && result?.version === version && result.data && !result.error) {
    return result
  }
  return key && key === result?.key ? result : undefined
}

const wikiKey = (value: string) => value.normalize('NFKC').trim().toLowerCase()

function indexLensPages<T extends LensRow>(pages: T[]) {
  const index = new Map<string, T | null>()
  for (const page of pages) {
    for (const label of [page.id, page.title, ...page.aliases]) {
      const key = wikiKey(label)
      const existing = index.get(key)
      index.set(key, existing === undefined || existing === page ? page : null)
    }
  }
  return index
}

export function lensLinkResolver<T extends LensRow>(pages: T[]) {
  const index = indexLensPages(pages)
  return (target: string) => index.get(wikiKey(target.split('#')[0]))
}

async function loadLensPreview(request: LensCall, id: string) {
  const { page } = z
    .object({ page: lensPage })
    .parse(await request({ action: 'page.show', id, input: { excerptOnly: true } }))
  return page.body
    .slice(0, 1024)
    .replace(/^#+\s*/gm, '')
    .replace(/\[\^[-\w]+\]/g, '')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, '$1')
}

export function useLensVersion(workspace: string, cancel: () => void) {
  const cancelPending = useEffectEvent(cancel)
  const [version, refresh] = useReducer((n) => n + 1, 0)
  const [epoch, reset] = useReducer((n) => n + 1, 0)
  const visible = useInvestmentVisible()
  const dirty = useRef(false)
  useEffect(() => {
    if (visible && dirty.current) {
      dirty.current = false
      refresh()
    }
    return window.api.loupist?.subscribe((notice) => {
      if (notice.workspace !== workspace || notice.domain !== 'knowledge') {
        return
      }
      if (notice.revoked || ('withdrawn' in notice && notice.withdrawn)) {
        dirty.current = false
        cancelPending()
        reset()
      } else if (!notice.chatKnowledge) {
        if (visible) {
          refresh()
        } else {
          dirty.current = true
        }
      }
    })
  }, [workspace, visible])
  return { epoch, version, refresh }
}
