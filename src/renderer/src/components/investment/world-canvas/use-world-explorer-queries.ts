import { useCallback, useEffect, useMemo, useState } from 'react'
import type { Translate } from '@/i18n/use-translate'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import type { WorldHit, WorldPage, WorldQuery } from '../../../../../shared/loupist/world-query'
import {
  buildWorldQueryRequest,
  INITIAL_WORLD_EXPLORER_STATE,
  filterWorldPage,
  type WorldExplorerState
} from './world-explorer-state'

type QueryKey = { selector: string; host: string; queryRequest: WorldQuery; refreshTick: number }

function mergeWorldPages(base: WorldPage, next: WorldPage): WorldPage {
  const seenNodes = new Set(base.nodes.map((node) => node.id))
  const seenEdges = new Set(base.edges.map((edge) => edge.id))
  const seenHits = new Set(base.hits.map((hit) => hit.revisionId))
  const nodes = [...base.nodes, ...next.nodes.filter((n) => !seenNodes.has(n.id))]
  const edges = [...base.edges, ...next.edges.filter((e) => !seenEdges.has(e.id))]
  // Advance a whole window when the combined canvas would exceed its primitive budget.
  if (
    nodes.length > 150 ||
    nodes.length + edges.length > 350 ||
    base.collapsed !== next.collapsed
  ) {
    return next
  }
  const hits = [...base.hits, ...next.hits.filter((h) => !seenHits.has(h.revisionId))]
  return { ...next, nodes, edges, hits }
}

export function useWorldExplorerQueries(args: {
  workspace: string
  host: string
  state: WorldExplorerState
  t: Translate
}) {
  const { workspace, host, state, t } = args
  const api = host === 'local' ? window.api?.loupist : undefined
  const selector = `id:${workspace}`

  const [debouncedSearch, setDebouncedSearch] = useState(state.searchText)
  const searchText = state.searchText ? debouncedSearch : ''
  const [result, setResult] = useState<{
    key: QueryKey
    page: WorldPage | null
    failure?: 'unavailable' | 'disabled' | 'setup-required' | 'missing-binary'
  } | null>(null)
  const [initialLoading, setInitialLoading] = useState(() => Boolean(api))
  const [showPendingIndicator, setShowPendingIndicator] = useState(false)
  const [pendingPage, setPendingPage] = useState<WorldPage | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const [detailResult, setDetailResult] = useState<{
    page: WorldPage
    selectionKey: string
    hits: WorldHit[]
    cursor: number | null
    pending?: boolean
  } | null>(null)

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(state.searchText), 180)
    return () => clearTimeout(timer)
  }, [state.searchText])

  const effectiveState = useMemo(() => ({ ...state, searchText }), [searchText, state])
  const { searchMode, activePath, community, focusEntity, timeSlice, customAsOfDate } = state
  const queryRequest: WorldQuery = useMemo(
    () =>
      buildWorldQueryRequest({
        ...INITIAL_WORLD_EXPLORER_STATE,
        searchText,
        searchMode,
        activePath,
        community,
        focusEntity,
        timeSlice,
        customAsOfDate
      }),
    [searchText, searchMode, activePath, community, focusEntity, timeSlice, customAsOfDate]
  )
  const key = useMemo(
    () => ({ selector, host, queryRequest, refreshTick }),
    [selector, host, queryRequest, refreshTick]
  )
  const page = api && result?.key === key ? result.page : null
  const loadingMore = Boolean(page && pendingPage === page)
  const invalidate = useCallback(() => {
    setResult(null)
    setDetailResult(null)
    setPendingPage(null)
    setRefreshTick((n) => n + 1)
  }, [])

  const fail = useCallback(
    (message: string) => {
      const code = message.split(/:\s*/).at(-1)
      const failure =
        code === 'denied'
          ? 'unavailable'
          : code === 'setup-required' ||
              code === 'missing-binary' ||
              code === 'disabled' ||
              code === 'unavailable'
            ? code
            : undefined
      setResult({ key, page: null, failure })
      setDetailResult(null)
    },
    [key]
  )

  useEffect(() => {
    if (!api) {
      return
    }
    let active = true
    setPendingPage(null)
    setDetailResult(null)
    const pendingTimer = setTimeout(() => setShowPendingIndicator(true), 200)
    void api
      .worldQuery({
        ...key.queryRequest,
        selector: key.selector,
        requestId: createNonSecureContextUuid()
      })
      .then((response) => {
        if (active) {
          setResult({ key, page: response })
        }
      })
      .catch((err: unknown) => {
        if (active) {
          const msg = err instanceof Error ? err.message.trim() : ''
          fail(msg)
        }
      })
      .finally(() => {
        clearTimeout(pendingTimer)
        if (active) {
          setInitialLoading(false)
          setShowPendingIndicator(false)
        }
      })
    return () => {
      active = false
      clearTimeout(pendingTimer)
    }
  }, [api, key, fail])

  useEffect(() => {
    if (!api) {
      return
    }
    return api.subscribe((notice) => {
      if (
        notice.workspace === workspace &&
        notice.domain === 'knowledge' &&
        !notice.chatKnowledge
      ) {
        invalidate()
      }
    })
  }, [api, workspace, invalidate])

  const displayPage = useMemo(() => {
    if (!page) {
      return null
    }
    return filterWorldPage(page.canvas ? { ...page, ...page.canvas } : page, state.contestedOnly)
  }, [page, state.contestedOnly])

  const selectionKey = state.selection
    ? `${state.selection.kind}:${state.selection.id}:${page?.generation ?? 0}:${state.timeSlice}:${state.customAsOfDate}`
    : ''

  const detailTarget = useMemo<WorldQuery | null>(() => {
    if (!api || !displayPage || !state.selection) {
      return null
    }
    if (state.selection.kind === 'edge') {
      // A visible edge may cite evidence outside the overview's first hit window.
      const edge = displayPage.edges.find((item) => item.id === state.selection?.id)
      const missing = edge?.citations.filter(
        (c) => !displayPage.hits.some((hit) => hit.revisionId === c.revisionId)
      )
      return missing?.length
        ? { mode: 'search', query: missing.map((c) => c.revisionId).join(' '), limit: 150 }
        : null
    }
    const node = displayPage.nodes.find((item) => item.id === state.selection?.id)
    if (!node) {
      return null
    }
    const existingHits = displayPage.hits.filter((hit) =>
      node.kind === 'entity'
        ? hit.fromId === node.id || hit.toId === node.id
        : node.citations.some((c) => c.revisionId === hit.revisionId)
    )
    if (node.kind === 'entity' && existingHits.length >= node.evidenceCount) {
      return null
    }
    if (node.kind === 'supernode' && existingHits.length >= Math.min(3, node.evidenceCount)) {
      return null
    }
    return node.kind === 'supernode'
      ? { mode: 'neighborhood', communityId: node.communityId, limit: 40 }
      : { mode: 'neighborhood', from: node.id, hops: 1, limit: 150 }
  }, [api, displayPage, state.selection])

  const detail =
    page && detailResult?.page === page && detailResult.selectionKey === selectionKey
      ? detailResult
      : null

  useEffect(() => {
    if (!api || !detailTarget || !page || (detail && !detail.pending)) {
      return
    }
    let active = true
    const { asOf } = queryRequest
    void api
      .worldQuery({
        ...detailTarget,
        ...(asOf ? { asOf } : {}),
        selector,
        requestId: createNonSecureContextUuid(),
        ...(detail && detail.cursor !== null
          ? { cursor: detail.cursor, generation: page.generation }
          : {})
      })
      .then((res) => {
        if (active && res.generation === page.generation) {
          const hits = [...(detail?.hits ?? []), ...res.hits]
          const ids = detailTarget.query?.split(' ')
          const matches = ids ? hits.filter((hit) => ids.includes(hit.revisionId)) : hits
          setDetailResult({
            page,
            selectionKey,
            hits: matches,
            cursor: ids && ids.length === matches.length ? null : res.cursor
          })
        } else if (active) {
          invalidate()
        }
      })
      .catch((err: unknown) => {
        if (active) {
          const msg = err instanceof Error ? err.message.trim() : ''
          fail(msg)
        }
      })
    return () => {
      active = false
    }
  }, [api, detail, detailTarget, selectionKey, selector, page, queryRequest, invalidate, fail])

  const handleLoadMore = useCallback(() => {
    if (!api || !page || !displayPage || displayPage.cursor === null || loadingMore) {
      return
    }
    setPendingPage(page)
    void api
      .worldQuery({
        ...queryRequest,
        selector,
        cursor: displayPage.cursor,
        generation: page.generation,
        requestId: createNonSecureContextUuid()
      })
      .then((next) => {
        setResult((current) => {
          if (
            current?.key !== key ||
            current.page !== page ||
            next.generation !== page.generation
          ) {
            return current
          }
          return { key, page: mergeWorldPages(page, next) }
        })
      })
      .catch(() => {
        setResult((current) =>
          current?.key === key && current.page === page ? { key, page: null } : current
        )
      })
      .finally(() => setPendingPage((pending) => (pending === page ? null : pending)))
  }, [api, displayPage, key, loadingMore, page, queryRequest, selector])

  return {
    apiAvailable: Boolean(api),
    failure: result?.key === key ? result.failure : undefined,
    effectiveState,
    queryRequest,
    rawPage: page,
    displayPage,
    initialLoading,
    showPendingIndicator,
    loadingMore,
    errorMessage:
      result?.key === key && !result.page && !result.failure
        ? t('investment.worldCanvas.queryFailed', 'Could not load matching World records.')
        : null,
    detailHits: state.contestedOnly
      ? (detail?.hits.filter((hit) => hit.contested) ?? [])
      : (detail?.hits ?? []),
    detailLoading: Boolean(detailTarget && (!detail || detail.pending)),
    loadMoreDetails:
      detail && detail.cursor !== null && !detail.pending
        ? () => setDetailResult({ ...detail, pending: true })
        : undefined,
    handleLoadMore,
    refresh: invalidate
  }
}
