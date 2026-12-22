import { createDeadlineTimer } from '@/lib/send-retry-scheduling'
import { useInvestmentVisible } from '../investment-visibility'
import { knowledgeAccessFailure } from '../knowledge-access'
import { useWorldQuery } from './use-world-query'
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import type { Translate } from '@/i18n/use-translate'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import type { WorldHit, WorldPage, WorldQuery } from '../../../../../shared/loupist/world-query'
import {
  readWorldWindow,
  appendWorldPage,
  type WorldWindow,
  filterWorldPage,
  buildWorldDetailQuery
} from './world-explorer-pages'
import type { WorldExplorerState } from './world-explorer-state'

type QueryKey = {
  scope: { selector: string; host: string; queryRequest: WorldQuery }
  refreshTick: number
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
    window?: WorldWindow
    error?: boolean
    failure?: 'unavailable' | 'disabled' | 'setup-required' | 'missing-binary'
  } | null>(null)
  const [initialLoading, setInitialLoading] = useState(() => Boolean(api))
  const [showPendingIndicator, setShowPendingIndicator] = useState(false)
  const [pendingPage, setPendingPage] = useState<WorldPage | null>(null)
  const shown = useInvestmentVisible()
  const dirty = useRef(false)
  const reading = useRef(false)
  const latest = useRef(0)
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

  const queryRequest = useWorldQuery(state, searchText)
  const scope = useMemo(() => ({ selector, host, queryRequest }), [selector, host, queryRequest])
  const key = useMemo(() => ({ scope, refreshTick }), [scope, refreshTick])
  // Reuse the last authorized page only while refreshing this exact query.
  const visible = api && result?.key.scope === scope ? result.window : undefined
  const page = visible?.page ?? null
  const previousWindow = useEffectEvent(() => visible)
  const refreshing = !!page && result?.key !== key
  const loadingMore = Boolean(page && pendingPage === page)
  const invalidate = useCallback(() => setRefreshTick(++latest.current), [])

  const flush = useEffectEvent(() => {
    if (dirty.current && shown && !reading.current) {
      dirty.current = false
      invalidate()
    }
  })

  const fail = useCallback(
    (error: unknown, expected?: WorldPage) => {
      const failure = knowledgeAccessFailure(error)
      setResult((previous) => {
        if (expected && (previous?.key !== key || previous.window?.page !== expected)) {
          return previous
        }
        return {
          key,
          error: true,
          failure,
          window: !failure && previous?.key.scope === key.scope ? previous.window : undefined
        }
      })
      setDetailResult((previous) => {
        if (expected && previous?.page !== expected) {
          return previous
        }
        return !failure && previous ? { ...previous, pending: false } : null
      })
    },
    [key]
  )

  useEffect(() => {
    if (!api) {
      return
    }
    let active = true
    reading.current = true
    setPendingPage(null)
    const pendingTimer = setTimeout(() => setShowPendingIndicator(true), 200)
    const current = () => active && key.refreshTick === latest.current
    void readWorldWindow(
      (options) =>
        api.worldQuery({
          ...key.scope.queryRequest,
          ...options,
          selector: key.scope.selector,
          requestId: createNonSecureContextUuid()
        }),
      current,
      previousWindow()
    )
      .then((window) => {
        if (current()) {
          setResult({ key, window })
        }
      })
      .catch((err: unknown) => {
        if (current()) {
          fail(err)
        }
      })
      .finally(() => {
        clearTimeout(pendingTimer)
        if (current()) {
          setInitialLoading(false)
          setShowPendingIndicator(false)
          reading.current = false
          flush()
        }
      })
    return () => {
      active = false
      clearTimeout(pendingTimer)
    }
  }, [api, key, fail])

  useEffect(() => {
    const timer = createDeadlineTimer(flush)
    flush()
    const stop = api?.subscribe((notice) => {
      if (notice.domain !== 'knowledge' || notice.workspace !== workspace) {
        return
      }
      if (notice.revoked || ('withdrawn' in notice && notice.withdrawn)) {
        timer.cancel()
        dirty.current = false
        setResult(null)
        setDetailResult(null)
        setPendingPage(null)
        invalidate()
      } else if (!notice.chatKnowledge) {
        dirty.current = true
        if (shown) {
          timer.cancel()
          timer.scheduleBy(Date.now() + 250)
        }
      }
    })
    return () => {
      timer.cancel()
      stop?.()
    }
  }, [api, workspace, invalidate, shown])

  const displayPage = useMemo(() => {
    const input = page?.canvas ? { ...page, ...page.canvas } : page
    return input && filterWorldPage(input, state.contestedOnly)
  }, [page, state.contestedOnly])

  const selectionKey = state.selection
    ? `${state.selection.kind}:${state.selection.id}:${page?.generation ?? 0}:${state.timeSlice}:${state.customAsOfDate}`
    : ''

  const detailTarget = useMemo(
    () =>
      displayPage && state.selection ? buildWorldDetailQuery(displayPage, state.selection) : null,
    [displayPage, state.selection]
  )

  const detail =
    page && detailResult?.page === page && detailResult.selectionKey === selectionKey
      ? detailResult
      : null

  useEffect(() => {
    if (!api || refreshing || !detailTarget || !page || (detail && !detail.pending)) {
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
        if (active && key.refreshTick === latest.current && res.generation === page.generation) {
          const hits = [...(detail?.hits ?? []), ...res.hits]
          const ids = detailTarget.query?.split(' ')
          const matches = ids ? hits.filter((hit) => ids.includes(hit.revisionId)) : hits
          setDetailResult({
            page,
            selectionKey,
            hits: matches,
            cursor: ids && ids.length === matches.length ? null : res.cursor
          })
        } else if (active && key.refreshTick === latest.current) {
          invalidate()
        }
      })
      .catch((err: unknown) => {
        if (active && key.refreshTick === latest.current) {
          fail(err)
        }
      })
    return () => {
      active = false
    }
  }, [
    api,
    refreshing,
    key,
    detail,
    detailTarget,
    selectionKey,
    selector,
    page,
    queryRequest,
    invalidate,
    fail
  ])

  const handleLoadMore = useCallback(() => {
    if (!api || !page || !displayPage || displayPage.cursor === null || refreshing || loadingMore) {
      return
    }
    setPendingPage(page)
    const cursor = displayPage.cursor
    void api
      .worldQuery({
        ...queryRequest,
        selector,
        cursor,
        generation: page.generation,
        requestId: createNonSecureContextUuid()
      })
      .then((next) => {
        if (key.refreshTick !== latest.current) {
          return
        }
        setResult((current) => {
          if (
            current?.key !== key ||
            current.window?.page !== page ||
            next.generation !== page.generation
          ) {
            return current
          }
          return { key, window: appendWorldPage(current.window, next, cursor) }
        })
      })
      .catch((err: unknown) => {
        if (key.refreshTick === latest.current) {
          fail(err, page)
        }
      })
      .finally(() => setPendingPage((pending) => (pending === page ? null : pending)))
  }, [api, displayPage, key, refreshing, loadingMore, page, queryRequest, selector, fail])

  return {
    apiAvailable: Boolean(api),
    failure: result?.key === key ? result.failure : undefined,
    effectiveState: { ...state, searchText },
    queryRequest,
    rawPage: page,
    displayPage,
    initialLoading,
    showPendingIndicator,
    loadingMore,
    errorMessage:
      result?.key === key && result.error
        ? t('investment.worldCanvas.queryFailed', 'Could not load matching World records.')
        : null,
    detailHits: state.contestedOnly
      ? (detail?.hits.filter((hit) => hit.contested) ?? [])
      : (detail?.hits ?? []),
    detailLoading: Boolean(!result?.error && detailTarget && (!detail || detail.pending)),
    loadMoreDetails:
      detail && detail.cursor !== null && !detail.pending
        ? () => setDetailResult({ ...detail, pending: true })
        : undefined,
    handleLoadMore,
    refresh: invalidate,
    refreshAfterEdit: () => {
      setResult(null)
      setDetailResult(null)
      invalidate()
    }
  }
}
