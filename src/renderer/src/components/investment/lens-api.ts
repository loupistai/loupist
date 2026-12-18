import { useCallback, useEffect, useEffectEvent, useReducer, useState } from 'react'
import { z } from 'zod'
import { forecastHistory } from '../../../../shared/loupist/forecast-history'
import {
  citationSnapshot,
  evolutionEntry,
  lensPage,
  lensRules,
  lensSuggestion,
  type CitationSnapshot
} from '../../../../shared/loupist/lens-page'
import type { LensRequest } from '../../../../shared/loupist/lens-request'
import { lensCheck, snapshot } from '../../../../shared/loupist/lens-wiki'
import { canonicalSourceUrl } from '../../../../shared/loupist/public-source-url'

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
const detailSchema = z.object({
  page: lensPage,
  citations: z.array(citationSnapshot),
  evolution: z.array(evolutionEntry),
  bindings: z.array(bound),
  checks: z.array(lensCheck),
  readings: z.array(reading),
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
      .parse(await request({ ...query, offset: rows.length, limit: 50 }))
    rows.push(...batch)
    if (batch.length < 50) {
      return rows
    }
  }
}

export async function loadLibrary(request: LensCall) {
  const [pages, status, alerts] = await Promise.all([
    pageList(request, { action: 'list' }),
    request({ action: 'status' }).then((r) =>
      z.object({ legacyUnavailable: z.boolean().optional(), rulesEnabled: z.boolean() }).parse(r)
    ),
    request({ action: 'check.evaluate', input: { alertsOnly: true } })
      .then((r) => z.array(z.string()).parse(r))
      .catch(() => undefined)
  ])
  const attention = new Set([
    ...(alerts ?? []),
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
  return { pages: library, attention, alertsUnavailable: !alerts, ...status }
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

export async function loadPage(request: LensCall, id: string, includeHistory: boolean) {
  if (id === 'rules') {
    return { rules: lensRules.parse(await request({ action: 'rules.get' })) }
  }
  const detail = detailSchema.parse(await request({ action: 'page.show', id, includeHistory }))
  const [backlinks, suggestions] = await Promise.all([
    pageList(request, { action: 'backlinks', id: detail.page.id }),
    request({ action: 'suggestion.list', id: detail.page.id, limit: 1 }).then((r) =>
      z.array(lensSuggestion).parse(r)
    )
  ])
  const forecasts = detail.page.kind === 'thesis' ? pageForecasts(detail.evolution) : undefined
  return { detail: { ...detail, forecasts }, backlinks, suggestions }
}

export function useLensRead<T>(key: string, version: number, load: () => Promise<T>) {
  const [result, set] = useState<{ key: string; data?: T; error?: boolean }>()
  const read = useEffectEvent(load)
  useEffect(() => {
    if (!key) {
      return
    }
    let active = true
    void read().then(
      (data) => {
        if (active) {
          set({ key, data })
        }
      },
      () => {
        if (active) {
          set({ key, error: true })
        }
      }
    )
    return () => {
      active = false
    }
  }, [key, version])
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
  const { page } = detailSchema.parse(await request({ action: 'page.show', id }))
  return page.body
    .slice(0, 1024)
    .replace(/^#+\s*/gm, '')
    .replace(/\[\^[-\w]+\]/g, '')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, '$1')
}

export function useLensVersion(workspace: string) {
  const [version, refresh] = useReducer((n) => n + 1, 0)
  const [epoch, reset] = useReducer((n) => n + 1, 0)
  useEffect(
    () =>
      window.api.loupist?.subscribe((notice) => {
        if (notice.workspace !== workspace || notice.domain !== 'knowledge') {
          return
        }
        if (notice.revoked) {
          reset()
        }
        refresh()
      }),
    [workspace]
  )
  return { epoch, version, refresh }
}

export type GroupedCitedSource = {
  key: string
  index: number
  primary: CitationSnapshot
  citationIds: string[]
  quotes: { id: string; ids: string[]; quote: string }[]
}

const normSourceText = (value: string) =>
  value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')

function citationDocumentKey(item: CitationSnapshot): string {
  if (item.url) {
    return `url:${canonicalSourceUrl(item.url)}`
  }
  return `doc:${item.sourceType}|${normSourceText(item.title)}|${normSourceText(item.publisher ?? '')}|${item.publishedAt?.slice(0, 10) ?? ''}`
}

function richerCitation(current: CitationSnapshot, candidate: CitationSnapshot): CitationSnapshot {
  const score = (item: CitationSnapshot) =>
    (item.url ? 4 : 0) +
    (item.publisher ? 2 : 0) +
    (item.publishedAt ? 2 : 0) +
    (item.title.trim() ? 1 : 0)
  return score(candidate) > score(current) ? candidate : current
}

export function groupCitedSources(body: string, citations: LensDetail['citations']) {
  const refs = new Set([...body.matchAll(/\[\^([a-zA-Z0-9_-]{1,96})\]/g)].map((m) => m[1]))
  const byCitationId = new Map(citations.map((item) => [item.id, item]))
  const groups: GroupedCitedSource[] = []
  const byDocKey = new Map<string, GroupedCitedSource>()
  const byId = new Map<string, GroupedCitedSource>()
  const seenQuotes = new Map<string, Map<string, { id: string; ids: string[]; quote: string }>>()
  for (const id of refs) {
    const item = byCitationId.get(id)
    if (!item) {
      continue
    }
    const key = citationDocumentKey(item)
    let group = byDocKey.get(key)
    if (!group) {
      group = {
        key,
        index: groups.length + 1,
        primary: item,
        citationIds: [],
        quotes: []
      }
      byDocKey.set(key, group)
      groups.push(group)
      seenQuotes.set(key, new Map())
    } else {
      group.primary = richerCitation(group.primary, item)
    }
    group.citationIds.push(id)
    byId.set(id, group)
    const normalizedQuote = normSourceText(item.quote)
    const seen = seenQuotes.get(key)!
    const existingQuote = seen.get(normalizedQuote)
    if (!existingQuote) {
      const entry = { id, ids: [id], quote: item.quote }
      seen.set(normalizedQuote, entry)
      group.quotes.push(entry)
    } else {
      existingQuote.ids.push(id)
    }
  }
  return { groups, byId }
}

export function citedSources(body: string, citations: LensDetail['citations']) {
  return groupCitedSources(body, citations).groups.map((group) => group.primary)
}
