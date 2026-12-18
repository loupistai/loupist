import { deriveGlobalWindowsRuntimeDefaultFromLegacySettings } from '../../../../shared/execution-host/project-runtime-legacy-migration'
import {
  applyDefaultOnStatusBarItems,
  DEFAULT_ON_STATUS_BAR_FLAGS
} from '../../../../shared/status-bar/status-bar-defaults'
import { legacyTerminalScrollbackBytesToRows } from '../../../../shared/terminal/replay/terminal-scrollback-policy'
import { splitLegacyTerminalColorOverrides } from '../../../../shared/terminal-themes/terminal-color-overrides'
import { normalizePersistedWorkspaceStatuses } from '../../../../shared/workspace/status/workspace-statuses'
import { migrateTerminalAttentionDeprecationNotice } from '../../applying-settings/terminal-attention-deprecation-notice'

type Document = Record<string, unknown>
const statusMarkers = [
  '_workspaceStatusesDefaultOrderMigrated',
  '_workspaceStatusesReorderedDefaultRepaired',
  '_workspaceStatusesDefaultWorkflowMigrated',
  '_workspaceStatusesDefaultVisualsMigrated'
]
const barMarkers = Object.keys(DEFAULT_ON_STATUS_BAR_FLAGS)

function settings(value: Document) {
  // A telemetry-only secondary profile must keep its exact shape until first launch.
  if ('terminalScrollbackBytes' in value) {
    if (!('terminalScrollbackRows' in value)) {
      value.terminalScrollbackRows = legacyTerminalScrollbackBytesToRows(
        value.terminalScrollbackBytes
      )
    }
    delete value.terminalScrollbackBytes
  }
  if (
    value.uiLanguagePortugueseMigrationApplied !== true &&
    value.uiLanguage === 'plugin:stablyai.orca-portuguese/pt-BR'
  ) {
    value.uiLanguage = 'pt'
    value.uiLanguagePortugueseMigrationApplied = true
  }
  if (value.terminalMacOptionAsAltMigrated !== true && value.terminalMacOptionAsAlt === 'true') {
    value.terminalMacOptionAsAlt = 'auto'
    value.terminalMacOptionAsAltMigrated = true
  }
  delete value.enableGitHubAttribution
  if ('experimentalTerminalAttention' in value) {
    Object.assign(value, migrateTerminalAttentionDeprecationNotice(value))
    delete value.experimentalTerminalAttention
  }
  if (value.terminalColorOverridesSplit !== true && 'terminalColorOverrides' in value) {
    Object.assign(value, splitLegacyTerminalColorOverrides(value))
  }
  if (
    value.terminalTuiScrollSensitivityDefaultedToOne !== true &&
    'terminalTuiScrollSensitivity' in value
  ) {
    if (value.terminalTuiScrollSensitivity === 3) {
      value.terminalTuiScrollSensitivity = 1
    }
    value.terminalTuiScrollSensitivityDefaultedToOne = true
  }
  if (
    value.localWindowsRuntimeDefault === undefined &&
    ('localAgentRuntime' in value || 'terminalWindowsShell' in value)
  ) {
    value.localWindowsRuntimeDefault =
      deriveGlobalWindowsRuntimeDefaultFromLegacySettings(value).defaultRuntime
  }
  if (typeof value.experimentalCompactWorktreeCards === 'boolean') {
    value.compactWorktreeCards ??= value.experimentalCompactWorktreeCards
    delete value.experimentalCompactWorktreeCards
  }
}

function ui(value: Document) {
  if (!value._sortBySmartMigrated && value.sortBy === 'recent') {
    value.sortBy = 'smart'
    value._sortBySmartMigrated = true
  }
  if (value.rightSidebarTab === 'search' && value.rightSidebarExplorerView !== 'files') {
    value.rightSidebarExplorerView = 'search'
  }
  if (
    statusMarkers.some((key) => value[key] !== true) &&
    Array.isArray(value.workspaceStatuses) &&
    value.workspaceStatuses.every(
      (item) =>
        record(item) &&
        Object.keys(item).every((key) => ['id', 'label', 'icon', 'color'].includes(key))
    )
  ) {
    value.workspaceStatuses = normalizePersistedWorkspaceStatuses(value.workspaceStatuses, {
      migrateDefaultWorkflowStatuses: value._workspaceStatusesDefaultWorkflowMigrated !== true,
      repairReorderedDefaultStatuses: value._workspaceStatusesReorderedDefaultRepaired !== true,
      migrateLegacyDefaultStatusVisuals: value._workspaceStatusesDefaultVisualsMigrated !== true
    })
    for (const key of statusMarkers) {
      value[key] = true
    }
  }
  if (
    barMarkers.some((key) => value[key] !== true) &&
    Array.isArray(value.statusBarItems) &&
    value.statusBarItems.every((item) => typeof item === 'string')
  ) {
    const { items, flags } = applyDefaultOnStatusBarItems(value)
    Object.assign(value, flags, { statusBarItems: items })
  }
}

export function convertDocument(domain: string, value: Document): void {
  if (domain === 'settings') {
    settings(value)
  } else if (domain === 'ui') {
    ui(value)
  }
}

// Retained JSON recovery and non-strict Orca imports can supply older documents independently of SQLite.
export function convertImportedFields(
  profile: { settings?: unknown; ui?: unknown },
  markNeedsSave: () => void
) {
  const s = profile.settings
  if (
    record(s) &&
    ('terminalScrollbackBytes' in s ||
      'enableGitHubAttribution' in s ||
      'experimentalTerminalAttention' in s ||
      'experimentalCompactWorktreeCards' in s ||
      s.terminalMacOptionAsAltMigrated !== true ||
      s.uiLanguagePortugueseMigrationApplied !== true ||
      s.terminalTuiScrollSensitivityDefaultedToOne !== true ||
      s.terminalColorOverridesSplit !== true ||
      s.localWindowsRuntimeDefault === undefined)
  ) {
    applyImport(s, settings, markNeedsSave)
  }
  const u = profile.ui
  if (
    record(u) &&
    (!u._sortBySmartMigrated ||
      (u.rightSidebarTab === 'search' &&
        u.rightSidebarExplorerView !== 'files' &&
        u.rightSidebarExplorerView !== 'search') ||
      barMarkers.some((key) => u[key] !== true) ||
      statusMarkers.some((key) => u[key] !== true))
  ) {
    applyImport(u, ui, markNeedsSave)
  }
}

function applyImport(
  value: Document,
  convert: (value: Document) => void,
  markNeedsSave: () => void
) {
  const before = { ...value }
  convert(value)
  if (
    Object.keys(before).length !== Object.keys(value).length ||
    Object.keys(before).some(
      (key) => !Object.hasOwn(value, key) || !Object.is(value[key], before[key])
    )
  ) {
    markNeedsSave()
  }
}

function record(value: unknown): value is Document {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
