import { AGENT_EFFORT_LEVEL } from '../../../shared/agent-launch/choices/agent-effort-level'
import type { TuiAgent } from '../../../shared/agent-launch/catalog/tui-agent'
import { isAntigravityLeveledModel } from '../../../shared/agent-session/options/catalog-providers/agent-session-option-catalog-antigravity'
import { PI_THINKING_LEVELS } from '../../../shared/agent-session/options/reconciliation/structured-agent-session-effective-effort'
import {
  getCommitMessageAgentSpec,
  getCommitMessageModel
} from '../../../shared/source-control/ai/generation/commit-message-agent-spec'
import type {
  WorldProcessingEffortOption,
  WorldProcessingRoute
} from '../../../shared/world-processing'
import { claudeEffortLevel } from '../../claude/structured/launch/claude-structured-options'

export type RawWorldModelChoice = {
  id: string
  label?: string
  efforts?: readonly WorldProcessingEffortOption[]
  defaultEffort?: string
  effortsKnown?: boolean
}

function sanitizeEffortOptions(
  options: readonly WorldProcessingEffortOption[],
  isAllowed: (value: string) => boolean
): WorldProcessingEffortOption[] {
  const seen = new Set<string>()
  const sanitized: WorldProcessingEffortOption[] = []
  for (const option of options) {
    if (
      !AGENT_EFFORT_LEVEL.test(option.value) ||
      seen.has(option.value) ||
      !isAllowed(option.value)
    ) {
      continue
    }
    const label = option.label.trim().slice(0, 80)
    if (!label) {
      continue
    }
    seen.add(option.value)
    const description = option.description?.trim().slice(0, 240)
    const shortLabel = option.shortLabel?.trim().slice(0, 32)
    sanitized.push({
      value: option.value,
      label,
      ...(description ? { description } : {}),
      ...(shortLabel ? { shortLabel } : {})
    })
    if (sanitized.length >= 16) {
      break
    }
  }
  return sanitized
}

export function sanitizeWorldModelEfforts(
  agent: TuiAgent,
  modelId: string,
  rawModel: Omit<RawWorldModelChoice, 'id' | 'label'>
): Pick<WorldProcessingRoute, 'efforts' | 'defaultEffort'> {
  if (isAntigravityLeveledModel(agent, modelId)) {
    return {}
  }
  if (agent === 'pi' || agent === 'grok') {
    if (rawModel.effortsKnown === false || !rawModel.efforts?.length) {
      return {}
    }
    const efforts = sanitizeEffortOptions(rawModel.efforts, (value) =>
      agent === 'pi'
        ? PI_THINKING_LEVELS.includes(value)
        : ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(value)
    )
    if (!efforts.length) {
      return {}
    }
    const defaultEffort =
      rawModel.defaultEffort && efforts.some((option) => option.value === rawModel.defaultEffort)
        ? rawModel.defaultEffort
        : undefined
    return { efforts, ...(defaultEffort ? { defaultEffort } : {}) }
  }

  const staticModel = getCommitMessageModel(agent, modelId)
  if (agent !== 'claude') {
    const spec = getCommitMessageAgentSpec(agent)
    if (
      !spec ||
      spec.effortFlag.length === 0 ||
      (!staticModel?.thinkingLevels?.length && spec.modelSource !== 'dynamic')
    ) {
      return {}
    }
  }

  const hasExplicitCatalog = rawModel.efforts !== undefined && rawModel.effortsKnown !== false
  const candidates = hasExplicitCatalog
    ? rawModel.efforts
    : staticModel?.thinkingLevels?.map((level) => ({ value: level.id, label: level.label }))
  if (!candidates?.length) {
    return {}
  }

  const allowedStatic =
    agent !== 'claude' && staticModel?.thinkingLevels
      ? new Set(staticModel.thinkingLevels.map((level) => level.id))
      : null
  const efforts = sanitizeEffortOptions(candidates, (value) =>
    agent === 'claude'
      ? claudeEffortLevel(value) !== undefined
      : !allowedStatic || allowedStatic.has(value)
  )
  if (!efforts.length) {
    return {}
  }

  const candidateDefault = hasExplicitCatalog
    ? rawModel.defaultEffort
    : staticModel?.defaultThinkingLevel
  const defaultEffort =
    (candidateDefault && efforts.some((option) => option.value === candidateDefault)
      ? candidateDefault
      : undefined) ??
    (staticModel?.defaultThinkingLevel &&
    efforts.some((option) => option.value === staticModel.defaultThinkingLevel)
      ? staticModel.defaultThinkingLevel
      : undefined)
  return { efforts, ...(defaultEffort ? { defaultEffort } : {}) }
}
