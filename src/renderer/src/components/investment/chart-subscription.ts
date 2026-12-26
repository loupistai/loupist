import { applyChartTail, type BoundChart, type ChartResult } from '../../../../shared/chart'
import type { DesktopAssets } from '../../../../shared/desktop-assets'
import type { ChartCommand, Timeframe } from '../../../../shared/rpc-contract/chart-params'
import {
  acceptChartCandidate,
  mergePaneTfState,
  needsChartRefetch,
  readChartSnapshot,
  subscribeChartPrograms,
  syncChartTemplates
} from './chart-pane-sync'

type Listener = {
  setState: (state?: BoundChart) => void
  setProgram: (program?: Pick<BoundChart, 'programId' | 'programStatus'>) => void
  setDeleted: (deleted: boolean) => void
  clearError: () => void
  readFailed: () => void
  readSucceeded: () => void
}

export function subscribeChart(
  api: DesktopAssets,
  workspace: string,
  selector: string,
  symbol: string,
  pinned: string | undefined,
  paneTf: Timeframe | undefined,
  { setState, setProgram, setDeleted, clearError, readFailed, readSucceeded }: Listener
) {
  let generation = 0
  let current: BoundChart | undefined
  let intent = { tf: paneTf, pending: false }
  function accept(candidate: BoundChart) {
    const next = acceptChartCandidate(current, candidate)
    if (next) {
      current = next
      setState(next)
    }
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
    () => current?.scopeKey,
    setProgram,
    () => {
      recheckOwner = true
    }
  )
  const readCursor = { scope: '', cursor: -1 }
  let templates = 0
  let attempts = 0
  const canRetry = () => (attempts += 1) <= 2
  function retry() {
    attempts = 0
    void refresh()
  }
  async function refresh() {
    if (pending) {
      recheckOwner = true
      return
    }
    const request = generation
    const pane = intent
    pending = true
    recheckOwner = false
    try {
      const result = await readChartSnapshot(api, selector, symbol, pinned, pane.tf)
      pending = false
      if (live && (request !== generation || pane !== intent)) {
        void refresh()
        return
      }
      if (!live || !result?.state) {
        return
      }
      if (current && current.scopeKey !== result.scopeKey) {
        generation++
        current = undefined
        templates = 0
      }
      const latest = result.current ?? result.state
      if (result.scopeKey !== readCursor.scope || latest.cursor > readCursor.cursor) {
        attempts = 0
        Object.assign(readCursor, { scope: result.scopeKey, cursor: latest.cursor })
      }
      if (!pinned && !result.deleted && latest.cursor <= (removed.get(result.scopeKey) ?? -1)) {
        setDeleted(true)
        setState(undefined)
        current = undefined
        if (canRetry()) {
          void refresh()
        }
        return
      }
      if (!current || latest.cursor >= current.cursor) {
        setDeleted(!!result.deleted)
      }
      if (!current) {
        programs.refresh(result.scopeKey)
      }
      readSucceeded()
      pane.pending = false
      accept({ ...latest, selection: result.state.selection, scopeKey: result.scopeKey })
      if (
        needsChartRefetch({
          recheckOwner,
          latestCursor: latest.cursor,
          currentCursor: current?.cursor ?? -1,
          desiredCursor: desired.get(result.scopeKey) ?? -1,
          templates,
          currentTemplateVersion: current?.templateVersion ?? 0
        })
      ) {
        if (canRetry()) {
          void refresh()
        } else {
          readFailed()
        }
      } else {
        attempts = 0
      }
    } catch {
      pending = false
      if (live && (request !== generation || pane !== intent)) {
        void refresh()
        return
      }
      if (live && recheckOwner && canRetry()) {
        void refresh()
        return
      }
      if (live) {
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
    const prev = current
    if (!prev || prev.scopeKey !== n.scopeKey) {
      recheckOwner = true
      void refresh()
      return
    }
    if (n.objectRef.id === symbol && n.deleted && n.cursor > prev.cursor) {
      generation++
      setDeleted(true)
      clearError()
      current = undefined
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
            if (live && current?.scopeKey === sk) {
              accept({ ...current, templates: nextTemplates, templateVersion: tv })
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
    // Keep the previous frame visible without advancing its cursor past the requested read.
    if (intent.pending) {
      if (!pending) {
        void refresh()
      }
      return
    }
    const next = applyChartTail(prev, n)
    if (next) {
      accept(next)
      readSucceeded()
    } else {
      void refresh()
    }
  })
  void refresh()

  return {
    retry,
    select(tf: Timeframe | undefined) {
      if (pinned || tf === intent.tf) {
        return
      }
      intent = { tf, pending: tf !== current?.tf }
      if (intent.pending) {
        retry()
      }
    },
    run(
      command: ChartCommand,
      onSuccess: ((result: ChartResult) => void) | undefined,
      onFailure: (error: unknown) => void
    ) {
      const id = generation
      const pane = intent
      void api
        .chart({ selector, objectId: symbol, expectedScope: current?.scopeKey, command })
        .then(
          (result) => {
            if (!live || id !== generation) {
              return
            }
            if (result.state) {
              const next =
                pane === intent
                  ? mergePaneTfState(result.state, result.scopeKey, current, pane.tf)
                  : 'refresh'
              if (next === 'refresh') {
                retry()
              } else {
                accept(next)
              }
            }
            onSuccess?.(result)
          },
          (error: unknown) => {
            if (live && id === generation) {
              onFailure(error)
            }
          }
        )
    },
    stop() {
      live = false
      stop()
      programs.stop()
    }
  }
}
