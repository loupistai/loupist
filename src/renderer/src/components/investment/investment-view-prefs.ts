import { useCallback, useEffect, useState } from 'react'

const VIEW_PREFS_EVENT = 'loupist:investment-view-prefs'

export type WatchlistViewPrefs = {
  showTicker: boolean
  showExchange: boolean
  showCurrency: boolean
  showFigi: boolean
  showNotes: boolean
  density: 'comfortable' | 'compact'
  sortBy: 'added' | 'name' | 'symbol'
}

export type KnowledgeViewPrefs = {
  viewMode: 'cards' | 'graph'
  worldViewMode: 'graph' | 'list'
  showDates: boolean
  showRevisions: boolean
}

export const WORKSPACE_TREE_MIN_HEIGHT = 112
export const WORKSPACE_TREE_MAX_STORED_HEIGHT = 640

export function normalizeWorkspaceTreeHeight(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null
  }
  return Math.round(
    Math.min(WORKSPACE_TREE_MAX_STORED_HEIGHT, Math.max(WORKSPACE_TREE_MIN_HEIGHT, value))
  )
}

export type SidebarTreePrefs = {
  hideSessions: boolean
  hideCharts: boolean
  hideAutomations: boolean
  treeHeight: number | null
}

export type ChartPresetPrefs = {
  favorites: string[]
  savedStudies: string[] | null
}

export const WATCHLIST_PREFS_KEY = 'loupist:prefs:watchlist:v1'
export const KNOWLEDGE_PREFS_KEY = 'loupist:prefs:knowledge:v1'
export const SIDEBAR_TREE_PREFS_KEY = 'loupist:prefs:sidebar-tree:v1'
export const CHART_PRESETS_KEY = 'loupist:prefs:chart-presets:v1'

export const DEFAULT_WATCHLIST_PREFS: WatchlistViewPrefs = {
  showTicker: true,
  showExchange: true,
  showCurrency: true,
  showFigi: false,
  showNotes: false,
  density: 'comfortable',
  sortBy: 'added'
}

export const DEFAULT_KNOWLEDGE_PREFS: KnowledgeViewPrefs = {
  viewMode: 'cards',
  worldViewMode: 'graph',
  showDates: false,
  showRevisions: false
}

export const DEFAULT_SIDEBAR_TREE_PREFS: SidebarTreePrefs = {
  hideSessions: true,
  hideCharts: false,
  hideAutomations: false,
  treeHeight: null
}

export const DEFAULT_CHART_PRESET_PREFS: ChartPresetPrefs = {
  favorites: [],
  savedStudies: null
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mergeWithDefaults<T extends Record<string, unknown>>(defaults: T, parsed: unknown): T {
  if (!isPlainRecord(parsed)) {
    return defaults
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: result starts as defaults (T) and only overwrites keys that exist in defaults with runtime-validated matching types.
  const merged = { ...defaults } as Record<string, unknown>
  for (const key of Object.keys(defaults)) {
    if (Object.hasOwn(parsed, key) && parsed[key] !== undefined) {
      merged[key] = parsed[key]
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: every key matches defaults shape of T above.
  return merged as T
}

function readStoredObject<T extends Record<string, unknown>>(storageKey: string, defaults: T): T {
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) {
      return defaults
    }
    const parsed: unknown = JSON.parse(raw)
    return mergeWithDefaults(defaults, parsed)
  } catch {
    return defaults
  }
}

function writeStoredValue(storageKey: string, next: unknown): void {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(next))
    window.dispatchEvent(new CustomEvent(VIEW_PREFS_EVENT, { detail: { storageKey } }))
  } catch {
    // Ignore storage quota or disabled storage errors.
  }
}

function isDifferentStorageEvent(event: Event, storageKey: string): boolean {
  if (!(event instanceof CustomEvent) || !isPlainRecord(event.detail)) {
    return false
  }
  return typeof event.detail.storageKey === 'string' && event.detail.storageKey !== storageKey
}

/** Persistent view preferences synchronized across split panes via localStorage events. */
export function useInvestmentViewPrefs<T extends Record<string, unknown>>(
  storageKey: string,
  defaults: T
): readonly [T, (patch: Partial<T>) => void] {
  const [value, setValue] = useState<T>(() => readStoredObject(storageKey, defaults))

  useEffect(() => {
    const sync = (event: Event): void => {
      if (isDifferentStorageEvent(event, storageKey)) {
        return
      }
      setValue(readStoredObject(storageKey, defaults))
    }
    window.addEventListener(VIEW_PREFS_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(VIEW_PREFS_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [defaults, storageKey])

  const update = useCallback(
    (patch: Partial<T>) => {
      const current = readStoredObject(storageKey, defaults)
      const next = mergeWithDefaults(current, patch)
      setValue(next)
      writeStoredValue(storageKey, next)
    },
    [defaults, storageKey]
  )

  return [value, update] as const
}

export function useSidebarTreePrefs(): readonly [
  SidebarTreePrefs,
  (patch: Partial<SidebarTreePrefs>) => void
] {
  const [raw, setRaw] = useInvestmentViewPrefs(SIDEBAR_TREE_PREFS_KEY, DEFAULT_SIDEBAR_TREE_PREFS)
  const treeHeight = normalizeWorkspaceTreeHeight(raw.treeHeight)
  const value: SidebarTreePrefs = treeHeight === raw.treeHeight ? raw : { ...raw, treeHeight }
  const update = useCallback(
    (patch: Partial<SidebarTreePrefs>) => {
      setRaw(
        Object.hasOwn(patch, 'treeHeight')
          ? { ...patch, treeHeight: normalizeWorkspaceTreeHeight(patch.treeHeight) }
          : patch
      )
    },
    [setRaw]
  )
  return [value, update] as const
}
