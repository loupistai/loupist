import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { DEFAULT_LOCAL_ORCA_PROFILE_ID } from '../../../../shared/orca-profiles/orca-profiles'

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
  hideCharts: boolean
  hideAutomations: boolean
  treeHeight: number | null
}

export type ChartPresetPrefs = {
  favorites: string[]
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
  hideCharts: false,
  hideAutomations: false,
  treeHeight: null
}

export const DEFAULT_CHART_PRESET_PREFS: ChartPresetPrefs = {
  favorites: []
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validPreference(key: string, value: unknown): boolean {
  switch (key) {
    case 'density':
      return value === 'compact' || value === 'comfortable'
    case 'sortBy':
      return value === 'added' || value === 'name' || value === 'symbol'
    case 'viewMode':
      return value === 'graph' || value === 'cards'
    case 'worldViewMode':
      return value === 'graph' || value === 'list'
    case 'favorites':
      return (
        Array.isArray(value) &&
        value.length <= 512 &&
        value.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 256)
      )
    default:
      return typeof value === 'boolean'
  }
}

function mergeWithDefaults<T extends Record<string, unknown>>(defaults: T, parsed: unknown): T {
  if (!isPlainRecord(parsed)) {
    return defaults
  }
  const merged: Record<string, unknown> = { ...defaults }
  for (const key of Object.keys(defaults)) {
    if (!Object.hasOwn(parsed, key)) {
      continue
    }
    if (key === 'treeHeight') {
      merged[key] = normalizeWorkspaceTreeHeight(parsed[key])
    } else if (validPreference(key, parsed[key])) {
      merged[key] = parsed[key]
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only validated fields of the supplied defaults are replaced.
  return merged as T
}

function snapshot(storageKey: string | null) {
  try {
    return storageKey ? window.localStorage.getItem(storageKey) : null
  } catch {
    return null
  }
}
function decode<T extends Record<string, unknown>>(raw: string | null, defaults: T): T {
  try {
    return raw ? mergeWithDefaults(defaults, JSON.parse(raw)) : defaults
  } catch {
    return defaults
  }
}

function subscribe(notify: () => void) {
  window.addEventListener(VIEW_PREFS_EVENT, notify)
  window.addEventListener('storage', notify)
  return () => {
    window.removeEventListener(VIEW_PREFS_EVENT, notify)
    window.removeEventListener('storage', notify)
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

export function useInvestmentViewPrefs<T extends Record<string, unknown>>(
  key: string,
  defaults: T
): readonly [T, (patch: Partial<T>) => void] {
  const profile = useAppStoreKey('activeOrcaProfileId')
  // The original keys belong only to the default local profile.
  const storageKey = !profile
    ? null
    : profile === DEFAULT_LOCAL_ORCA_PROFILE_ID
      ? key
      : `${key}:${profile}`
  const raw = useSyncExternalStore(subscribe, () => snapshot(storageKey))
  const value = useMemo(() => decode(raw, defaults), [raw, defaults])
  const update = useCallback(
    (patch: Partial<T>) => {
      if (!storageKey) {
        return
      }
      const current = decode(snapshot(storageKey), defaults)
      writeStoredValue(storageKey, mergeWithDefaults(current, patch))
    },
    [defaults, storageKey]
  )
  return [value, update] as const
}

export function useSidebarTreePrefs() {
  return useInvestmentViewPrefs(SIDEBAR_TREE_PREFS_KEY, DEFAULT_SIDEBAR_TREE_PREFS)
}
