import { chartFailure } from './chart-error'
import { useCallback, useEffect, useState, useRef, useEffectEvent } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { applyChartTail, type BoundChart, type ChartResult } from '../../../../shared/chart'
import type { DesktopAssets } from '../../../../shared/desktop-assets'
import type { ChartCommand } from '../../../../shared/rpc-contract/chart-params'
import { isEmptyChartObjectId } from './workspace-object-ref'

export function useChart(
  api: DesktopAssets | undefined,
  workspace: string,
  symbol: string,
  pinned?: string
) {
  const t = useTranslate()
  const [state, setState] = useState<BoundChart>()
  const [error, setError] = useState('')
  const [readError, setReadError] = useState('')
  const [program, setProgram] = useState<Pick<BoundChart, 'programId' | 'programStatus'>>()
  const [deleted, setDeleted] = useState(false)

  const retry = useRef<() => void>(() => {})
  const [stale, setStale] = useState(false)
  const generation = useRef(0)
  const selector = `id:${workspace}`
  const current = useRef<BoundChart | undefined>(undefined)
  const accept = useCallback((next: BoundChart) => {
    const prev = current.current
    if (prev && (prev.scopeKey !== next.scopeKey || prev.cursor > next.cursor)) {
      return
    }
    if (prev && (prev.templateVersion ?? 0) > (next.templateVersion ?? 0)) {
      next = { ...next, templates: prev.templates, templateVersion: prev.templateVersion }
    }
    current.current = next
    setState(next)
  }, [])
  const readFailed = useEffectEvent(() =>
    setReadError(
      pinned
        ? t(
            'investment.chart.snapshotUnavailable',
            'This chart citation is unavailable. Open the latest chart instead.'
          )
        : t(
            'investment.chart.readFailed',
            'Could not open this chart. Check the workspace and chart name.'
          )
    )
  )
  useEffect(() => {
    function invalidate() {
      generation.current++
    }
    invalidate()
    current.current = undefined
    setState(undefined)
    setProgram(undefined)
    setDeleted(false)
    setReadError('')
    setStale(false)
    setError('')
    if (!api || isEmptyChartObjectId(symbol)) {
      return
    }
    let live = true
    const desired = new Map<string, number>()
    const removed = new Map<string, number>()
    let pending = false
    let recheckOwner = false
    let programGeneration = 0
    function refreshProgram(expectedScope: string) {
      if (!api || pinned) {
        return
      }
      programGeneration += 1
      const id = programGeneration
      void api
        .chart({ selector, objectId: symbol, expectedScope, command: { action: 'list' } })
        .then((result) => {
          if (live && id === programGeneration && current.current?.scopeKey === expectedScope) {
            const row = result.summaries?.find((entry) => entry.id === symbol)
            setProgram({ programId: row?.programId, programStatus: row?.programStatus })
          }
        })
        .catch(() => {
          if (live && id === programGeneration) {
            setProgram(undefined)
          }
        })
    }
    let templates = 0
    let attempts = 0
    const canRetry = () => {
      attempts += 1
      return attempts <= 2
    }
    retry.current = () => {
      attempts = 0
      void refresh()
    }
    async function refresh() {
      if (pending) {
        recheckOwner = true
        return
      }
      const request = generation.current
      pending = true
      recheckOwner = false
      try {
        const result = await api?.chart({
          selector,
          objectId: symbol,
          command: { action: 'read-selection', revision: pinned }
        })
        pending = false
        if (live && request !== generation.current) {
          void refresh()
          return
        }
        if (!live || !result?.state) {
          return
        }
        if (current.current && current.current.scopeKey !== result.scopeKey) {
          invalidate()
          current.current = undefined
          templates = 0
        }
        const latest = result.current ?? result.state
        if (!pinned && !result.deleted && latest.cursor <= (removed.get(result.scopeKey) ?? -1)) {
          setDeleted(true)
          setState(undefined)
          current.current = undefined
          if (canRetry()) {
            void refresh()
          }
          return
        }
        if (!current.current || latest.cursor >= current.current.cursor) {
          setDeleted(!!result.deleted)
        }
        if (!current.current) {
          refreshProgram(result.scopeKey)
        }
        setStale(false)
        setReadError('')
        accept({ ...latest, selection: result.state.selection, scopeKey: result.scopeKey })
        if (
          recheckOwner ||
          Math.max(latest.cursor, current.current?.cursor ?? -1) <
            (desired.get(result.scopeKey) ?? -1) ||
          templates > (current.current?.templateVersion ?? 0)
        ) {
          if (canRetry()) {
            void refresh()
          } else {
            setStale(true)
            readFailed()
          }
        } else {
          attempts = 0
        }
      } catch {
        pending = false
        if (live && request !== generation.current) {
          void refresh()
          return
        }
        if (live && recheckOwner && canRetry()) {
          void refresh()
          return
        }
        if (live) {
          setStale(true)
          readFailed()
        }
      }
    }
    const off = window.api?.loupist?.subscribe((notice) => {
      if (!pinned && notice.workspace === workspace && notice.domain === 'programs') {
        if (current.current) {
          refreshProgram(current.current.scopeKey)
        } else {
          recheckOwner = true
        }
      }
    })
    const stop = api.onChartChanged((n) => {
      if (pinned || n.workspace !== workspace) {
        return
      }
      const observed = desired.get(n.scopeKey) ?? -1
      if (n.objectRef.id === symbol && n.cursor > observed) {
        desired.set(n.scopeKey, n.cursor)
        if (n.deleted) {
          removed.set(n.scopeKey, n.cursor)
        }
      }
      const prev = current.current
      if (!prev || prev.scopeKey !== n.scopeKey) {
        recheckOwner = true
        void refresh()
        return
      }
      if (n.objectRef.id === symbol && n.deleted && n.cursor > prev.cursor) {
        invalidate()
        setDeleted(true)
        setError('')
        current.current = undefined
        setState(undefined)
        void refresh()
        return
      }
      if (n.templateVersion !== undefined) {
        if (n.templateVersion > Math.max(templates, prev.templateVersion ?? 0)) {
          templates = n.templateVersion
          void api
            .chart({
              selector,
              objectId: symbol,
              expectedScope: prev.scopeKey,
              command: { action: 'template-list' }
            })
            .then((result) => {
              if (live && current.current?.scopeKey === result.scopeKey && result.templates) {
                accept({
                  ...current.current,
                  templates: result.templates,
                  templateVersion: result.templateVersion
                })
              }
            })
            .catch(() => {
              if (live) {
                void refresh()
              }
            })
        }
        return
      }
      if (n.objectRef.id !== symbol || n.cursor < observed || n.cursor <= prev.cursor) {
        return
      }
      const next = applyChartTail(prev, n)
      if (next) {
        accept(next)
        setStale(false)
        setReadError('')
      } else {
        void refresh()
      }
    })
    void refresh()
    return () => {
      invalidate()
      live = false
      stop()
      off?.()
    }
  }, [api, selector, symbol, pinned, workspace, accept])
  const run = (
    command: ChartCommand,
    onSuccess?: (result: ChartResult) => void,
    onFailure?: (message: string) => void
  ) => {
    if (!api || pinned || deleted || isEmptyChartObjectId(symbol)) {
      return
    }
    setError('')
    const id = generation.current
    void api
      .chart({ selector, objectId: symbol, expectedScope: state?.scopeKey, command })
      .then((result) => {
        if (id === generation.current) {
          if (result.state) {
            accept({ ...result.state, scopeKey: result.scopeKey })
          }
          onSuccess?.(result)
        }
      })
      .catch((e: unknown) => {
        if (id === generation.current) {
          const message = chartFailure(t, command, e)
          const report = onFailure ?? setError
          report(message)
        }
      })
  }

  return {
    state,
    program,
    deleted,
    stale,
    retry: () => retry.current(),
    error: readError || error,
    setError,
    selector,
    run
  }
}
