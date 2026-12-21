import { BoundedMap } from '../../../shared/collections/bounded-map'
import type { StructuredAgentSessionTurnContextPlan } from '../../native-chat/agent-session-wire/structured-agent-session-turn-context'
import { NO_LINKED_SKILLS } from '../../native-chat/native-chat-skill-roots'
import type { StructuredAgentSessionRuntimeDeps } from '../../runtime/agent-session/installation/structured-agent-session-runtime-contract'
import {
  type BundledLoupistSkillsBundle,
  prepareBundledLoupistSkills
} from './bundled-skills-delivery'
import { readSessionKnowledgePolicy } from './chat-knowledge-settings'
import { clearLensInstruction, rememberLensInstruction } from './lens-instruction'
import {
  loupistBotInstructions,
  loupistKnowledgeToggleDeltaNote,
  loupistKnowledgeToggleKey,
  loupistWorkspaceInstructions
} from './session-instructions'

type LoupistSessionWiringSurface = Pick<
  StructuredAgentSessionRuntimeDeps,
  | 'resolveSessionInstructions'
  | 'resolveSessionOwnSkills'
  | 'resolveSessionLinkedSkills'
  | 'prepareSessionLinkedSkills'
  | 'turnContext'
  | 'readOnlySession'
  | 'isBotHome'
>

type LoupistContextDeps = {
  readPolicy?: typeof readSessionKnowledgePolicy
  prepareSkills?: (options: {
    knowledgeEnabled: boolean
  }) => Promise<BundledLoupistSkillsBundle | null>
}

type TrackedSessionState = {
  workspaceId: string
  deliveredKey: string
  eachStart: boolean
  generation: number
}

export function withLoupistSessionContext<T extends LoupistSessionWiringSurface>(
  base: T,
  deps: LoupistContextDeps = {}
): T {
  const readPolicy = deps.readPolicy ?? readSessionKnowledgePolicy
  const prepareSkills =
    deps.prepareSkills ??
    (({ knowledgeEnabled }: { knowledgeEnabled: boolean }) =>
      prepareBundledLoupistSkills({ knowledgeEnabled }))

  const tracked = new BoundedMap<string, TrackedSessionState>({ maxEntries: 2_000 })
  const isExcluded = (sessionId: string): boolean =>
    (base.readOnlySession?.(sessionId) ?? null) !== null

  const resolveBundledSkills = async (workspaceId: string, sessionId: string) => {
    const { enabled } = await readPolicy(workspaceId, sessionId, false)
    return prepareSkills({ knowledgeEnabled: enabled })
  }

  const mergeKnowledgeDelta = async (
    sessionId: string,
    basePlan: StructuredAgentSessionTurnContextPlan | null
  ): Promise<StructuredAgentSessionTurnContextPlan | null> => {
    if (isExcluded(sessionId)) {
      return basePlan
    }
    const entry = tracked.get(sessionId)
    if (!entry) {
      return basePlan
    }
    const expectedGeneration = entry.generation
    const expectedWorkspaceId = entry.workspaceId
    const policy = await readPolicy(expectedWorkspaceId, sessionId)
    const enabled = policy.enabled
    const bot = base.isBotHome?.(expectedWorkspaceId) ?? false
    const rules = enabled && !bot ? policy.rules : undefined
    const current = tracked.get(sessionId)
    if (
      !current ||
      current.generation !== expectedGeneration ||
      current.workspaceId !== expectedWorkspaceId
    ) {
      return basePlan
    }
    const nextKey = loupistKnowledgeToggleKey(enabled, rules)
    if (nextKey === current.deliveredKey) {
      return basePlan
    }
    const delta = loupistKnowledgeToggleDeltaNote(enabled, rules, policy.hasContent, bot)
    return {
      ...basePlan,
      text: [basePlan?.text, delta].filter(Boolean).join('\n\n'),
      given: (receipt) => {
        basePlan?.given(receipt)
        const latest = tracked.get(sessionId)
        if (
          latest &&
          latest.generation === expectedGeneration &&
          latest.workspaceId === expectedWorkspaceId
        ) {
          tracked.set(sessionId, {
            ...latest,
            deliveredKey: nextKey,
            generation: latest.generation + 1
          })
        }
      }
    }
  }

  return {
    ...base,

    resolveSessionInstructions: async (record, launchDirectory, linkedSkills, eachStart) => {
      if (isExcluded(record.sessionId)) {
        return (
          (await base.resolveSessionInstructions?.(
            record,
            launchDirectory,
            linkedSkills,
            eachStart
          )) ?? null
        )
      }
      const workspaceId = record.location.workspaceId
      clearLensInstruction(record.sessionId)
      const isBot = base.isBotHome?.(workspaceId) === true
      const policy = await readPolicy(workspaceId, record.sessionId)
      const { enabled, hasContent } = policy
      const rules = enabled && !isBot ? policy.rules : undefined
      const key = loupistKnowledgeToggleKey(enabled, rules)
      const existing = tracked.get(record.sessionId)
      if (!existing) {
        tracked.set(record.sessionId, { workspaceId, deliveredKey: key, eachStart, generation: 1 })
      } else if (eachStart || record.providerHandleChain.length === 0) {
        tracked.set(record.sessionId, {
          workspaceId,
          deliveredKey: key,
          eachStart,
          generation: existing.generation + 1
        })
      } else if (existing.workspaceId !== workspaceId) {
        // Resumed across workspaces on a cached-instruction provider: keep previously delivered key so the next turn emits a delta if needed.
        tracked.set(record.sessionId, {
          workspaceId,
          deliveredKey: existing.deliveredKey,
          eachStart,
          generation: existing.generation + 1
        })
      }
      if (!isBot) {
        return loupistWorkspaceInstructions({
          knowledgeEnabled: enabled,
          hasKnowledgeContent: hasContent,
          rules
        })
      }
      const baseInstructions =
        (await base.resolveSessionInstructions?.(
          record,
          launchDirectory,
          linkedSkills,
          eachStart
        )) ?? null
      const pointer = loupistBotInstructions({ knowledgeEnabled: enabled })
      return [baseInstructions, pointer].filter(Boolean).join('\n\n')
    },

    resolveSessionOwnSkills: async (record) => {
      const baseSkills = (await base.resolveSessionOwnSkills?.(record)) ?? []
      if (isExcluded(record.sessionId)) {
        return baseSkills
      }
      const bundle = await resolveBundledSkills(record.location.workspaceId, record.sessionId)
      return bundle ? [...new Set([...baseSkills, ...bundle.skillFolders])] : baseSkills
    },

    resolveSessionLinkedSkills: async (record) => {
      if (isExcluded(record.sessionId) || base.isBotHome?.(record.location.workspaceId) === true) {
        return (await base.resolveSessionLinkedSkills?.(record)) ?? NO_LINKED_SKILLS
      }
      const bundle = await resolveBundledSkills(record.location.workspaceId, record.sessionId)
      return bundle?.linked ?? NO_LINKED_SKILLS
    },

    prepareSessionLinkedSkills: async (record) => {
      if (isExcluded(record.sessionId) || base.isBotHome?.(record.location.workspaceId) === true) {
        return (await base.prepareSessionLinkedSkills?.(record)) ?? NO_LINKED_SKILLS
      }
      const bundle = await resolveBundledSkills(record.location.workspaceId, record.sessionId)
      return bundle?.linked ?? NO_LINKED_SKILLS
    },

    ...(base.turnContext
      ? {
          turnContext: {
            ...base.turnContext,
            handedOver: (sessionId, message) => {
              clearLensInstruction(sessionId)
              base.turnContext?.handedOver?.(sessionId, message)
              const state = tracked.get(sessionId)
              if (state && !isExcluded(sessionId)) {
                rememberLensInstruction(sessionId, message)
              }
            },
            turnReplied: (...args) => {
              clearLensInstruction(args[0])
              base.turnContext?.turnReplied?.(...args)
            },
            turnEnded: (...args) => {
              clearLensInstruction(args[0])
              base.turnContext?.turnEnded?.(...args)
            },
            plan: async (sessionId, message, held, clientMessageId) => {
              const basePlan =
                (await base.turnContext?.plan(sessionId, message, held, clientMessageId)) ?? null
              return mergeKnowledgeDelta(sessionId, basePlan)
            },
            ...(base.turnContext.launchUpdate
              ? {
                  launchUpdate: async (sessionId, message, held, clientMessageId) => {
                    const basePlan =
                      (await base.turnContext?.launchUpdate?.(
                        sessionId,
                        message,
                        held,
                        clientMessageId
                      )) ?? null
                    return mergeKnowledgeDelta(sessionId, basePlan)
                  }
                }
              : {})
          }
        }
      : {})
  }
}
