import { chartFailure } from './chart-error'
import {
  acceptChartCandidate,
  mergePaneTfState,
  needsChartRefetch,
  readChartSnapshot,
  subscribeChartPrograms,
  syncChartTemplates
} from './chart-pane-sync'
import { useCallback, useEffect, useLayoutEffect, useState, useRef, useEffectEvent } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { applyChartTail, type BoundChart, type ChartResult } from '../../../../shared/chart'
import type { DesktopAssets } from '../../../../shared/desktop-assets'
import type { ChartCommand, Timeframe } from '../../../../shared/rpc-contract/chart-params'
import { isEmptyChartObjectId } from './workspace-object-ref'

export function useChart(
  api: DesktopAssets | undefined,
  workspace: string,
  symbol: string,
  pinned?: string,
  paneTf?: Timeframe
) {
  const t = useTranslate()
  const [state, setState] = useState<BoundChart>()
  const [error, setError] = useState('')
  const [readError, setReadError] = useState('')
  const [program, setProgram] = useState<Pick<BoundChart, 'programId' | 'programStatus'>>()
  const [deleted, setDeleted] = useState(false)

  const retry = useRef<() => void>(() => {})
  const paneTfRef = useRef<Timeframe | undefined>(paneTf)
  useLayoutEffect(() => {
    paneTfRef.current = paneTf
  }, [paneTf])
  const [stale, setStale] = useState(false)
  const generation = useRef(0)
  const selector = `id:${workspace}`
  const current = useRef<BoundChart | undefined>(undefined)
  const accept = useCallback((candidate: BoundChart) => {
    const next = acceptChartCandidate(current.current, candidate)
    if (next) {
      current.current = next
      setState(next)
    }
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
    const programs = subscribeChartPrograms(
      api,
      workspace,
      selector,
      symbol,
      pinned,
      () => current.current?.scopeKey,
      setProgram,
      () => {
        recheckOwner = true
      }
    )
    const readCursor = { scope: '', cursor: -1 }
    let templates = 0
    const retryState = { count: 0 }
    const canRetry = () => (retryState.count += 1) <= 2
    retry.current = () => {
      retryState.count = 0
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
        const result = await readChartSnapshot(api!, selector, symbol, pinned, paneTfRef.current)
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
        if (result.scopeKey !== readCursor.scope || latest.cursor > readCursor.cursor) {
          retryState.count = 0
          Object.assign(readCursor, { scope: result.scopeKey, cursor: latest.cursor })
        }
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
          programs.refresh(result.scopeKey)
        }
        setStale(false)
        setReadError('')
        accept({ ...latest, selection: result.state.selection, scopeKey: result.scopeKey })
        if (
          needsChartRefetch({
            recheckOwner,
            latestCursor: latest.cursor,
            currentCursor: current.current?.cursor ?? -1,
            desiredCursor: desired.get(result.scopeKey) ?? -1,
            templates,
            currentTemplateVersion: current.current?.templateVersion ?? 0
          })
        ) {
          if (canRetry()) {
            void refresh()
          } else {
            setStale(true)
            readFailed()
          }
        } else {
          retryState.count = 0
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
          syncChartTemplates(
            api,
            selector,
            symbol,
            prev.scopeKey,
            (sk, nextTemplates, tv) => {
              if (live && current.current?.scopeKey === sk) {
                accept({ ...current.current, templates: nextTemplates, templateVersion: tv })
              }
            },
            () => {
              if (live) {
                void refresh()
              }
            }
          )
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
      programs.stop()
    }
  }, [api, selector, symbol, pinned, workspace, accept])
  useEffect(() => {
    if (!pinned && paneTf && current.current && current.current.tf !== paneTf) {
      retry.current()
    }
  }, [paneTf, pinned])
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
    void api.chart({ selector, objectId: symbol, expectedScope: state?.scopeKey, command }).then(
      (result) => {
        if (id !== generation.current) {
          return
        }
        if (result.state) {
          const next = mergePaneTfState(
            result.state,
            result.scopeKey,
            current.current,
            paneTfRef.current
          )
          if (next === 'refresh') {
            retry.current()
          } else {
            accept(next)
          }
        }
        onSuccess?.(result)
      },
      (e: unknown) => {
        if (id === generation.current) {
          ;(onFailure ?? setError)(chartFailure(t, command, e))
        }
      }
    )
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
