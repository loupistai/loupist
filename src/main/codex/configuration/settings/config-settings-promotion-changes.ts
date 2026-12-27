import { resolveUntrackedCodexSetting } from './config-settings-conflict-resolution'
import type { CodexSettingsBaseline, CodexSettingsConflict } from './config-settings-baseline'
import {
  PROMOTED_STRUCTURED_KEYS,
  type TopLevelSettingValue
} from '../toml/config-toml-promoted-setting-values'

export type CodexSettingsPromotionPlan = {
  conflicts: ReadonlyMap<string, CodexSettingsConflict>
  runtimeValuesToPreserve: ReadonlyMap<string, string | null>
  /** MCP names the previous mirror copied from the canonical source. */
  mirroredMcpServers: ReadonlySet<string>
  mirroredMcpServerRoot: boolean
  /** Folder refusals the previous mirror copied from the canonical source. */
  mirroredRefusals: ReadonlySet<string>
  /** A pass found ~/.codex outside any WSL distro; the baseline records it to skip that check later. */
  nativeSource?: boolean
  confirmNativeSource?: string
  /** Raw runtime config observed when this promotion plan was computed (null when absent). */
  observedRuntimeConfig?: string | null
}

export function emptyPromotionPlan(): CodexSettingsPromotionPlan {
  return {
    conflicts: new Map(),
    runtimeValuesToPreserve: new Map(),
    mirroredMcpServers: new Set(),
    mirroredMcpServerRoot: false,
    mirroredRefusals: new Set()
  }
}

export type PromotionCollectionContext = {
  baseline: CodexSettingsBaseline
  runtimeValues: ReadonlyMap<string, TopLevelSettingValue>
  systemValues: ReadonlyMap<string, TopLevelSettingValue>
  updates: Map<string, string>
  conflicts: Map<string, CodexSettingsConflict>
  runtimeValuesToPreserve: Map<string, string | null>
}

export function collectPromotionChanges(context: PromotionCollectionContext): void {
  for (const key of PROMOTED_STRUCTURED_KEYS) {
    const runtimeRaw = getComparableRaw(context.runtimeValues.get(key))
    const systemRaw = getComparableRaw(context.systemValues.get(key))
    if (runtimeRaw === undefined || systemRaw === undefined) {
      continue
    }

    const existingConflict = context.baseline.conflicts.get(key)
    if (existingConflict || !context.baseline.settings.has(key)) {
      const resolution = resolveUntrackedCodexSetting(runtimeRaw, systemRaw, existingConflict)
      if (resolution.action === 'promote-runtime') {
        context.updates.set(key, resolution.raw)
      } else if (resolution.action === 'preserve') {
        // Without an ancestor, preserve both values until a later edit resolves the conflict.
        context.conflicts.set(key, resolution.conflict)
        context.runtimeValuesToPreserve.set(key, runtimeRaw)
      }
      continue
    }

    if (runtimeRaw === null || runtimeRaw === context.baseline.settings.get(key)) {
      continue
    }
    // Canonical edits win when both sides changed from the known baseline.
    if (systemRaw !== context.baseline.settings.get(key)) {
      continue
    }
    context.updates.set(key, runtimeRaw)
  }
}

// Keep local edits in the Loupist mirror without publishing them to the user's Codex config.
export function preserveProfileEdits(
  {
    updates,
    conflicts,
    runtimeValuesToPreserve
  }: Pick<PromotionCollectionContext, 'updates' | 'conflicts' | 'runtimeValuesToPreserve'>,
  baseline: CodexSettingsBaseline | null
) {
  for (const [key, runtime] of updates) {
    conflicts.set(key, { runtime, system: baseline?.settings.get(key) ?? null })
    runtimeValuesToPreserve.set(key, runtime)
  }
}

function getComparableRaw(value: TopLevelSettingValue | undefined): string | null | undefined {
  if (!value) {
    return null
  }
  return value.multiline ? undefined : value.raw
}
