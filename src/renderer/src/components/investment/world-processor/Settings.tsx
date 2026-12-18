import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { AgentLaunchPickerDropdown } from '@/components/agent/AgentLaunchPickerDropdown'
import { AgentLaunchPickerTriggerLabel } from '@/components/agent/AgentLaunchPickerTriggerLabel'
import { useAgentPickerDraftScope } from '@/components/agent/agent-launch-picker-drafts'
import { AgentVariantIcon } from '@/components/agent/icons/AgentVariantIcon'
import { isTuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent-config'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import type {
  AgentPickerDraft,
  AgentPickerEntry
} from '../../../../../shared/agent-launch/picker/agent-launch-picker'
import { unlistedModelLabel } from '../../../../../shared/agent-session/options/model-catalog/model-id-label'
import { formatAgentTypeLabel } from '../../../../../shared/agent-status/presentation/agent-type-label'
import type {
  WorldProcessingPreference,
  WorldProcessingRoute,
  WorldProcessingState
} from '../../../../../shared/world-processing'
import { Button } from '../../ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import type { ProcessingLabels } from './labels'

export type ExtractionChoice = WorldProcessingRoute | 'unset' | 'chat'

function routeKey(route: WorldProcessingRoute): string {
  return JSON.stringify([route.agent ?? 'pi', route.provider, route.model])
}

export function sameModel(left: WorldProcessingRoute, right: WorldProcessingRoute): boolean {
  return routeKey(left) === routeKey(right) && left.effort === right.effort
}

function buildWorldModelPickerData(
  choices: readonly WorldProcessingRoute[],
  value: WorldProcessingPreference
): {
  entries: AgentPickerEntry[]
  routeByKey: Map<string, WorldProcessingRoute>
} {
  const grouped = new Map<TuiAgent, WorldProcessingRoute[]>()
  const routeByKey = new Map<string, WorldProcessingRoute>()

  for (const row of choices) {
    const rawAgent = row.agent ?? 'pi'
    const agent: TuiAgent = isTuiAgent(rawAgent) ? rawAgent : 'pi'
    const list = grouped.get(agent)
    if (list) {
      list.push(row)
    } else {
      grouped.set(agent, [row])
    }
    routeByKey.set(routeKey(row), row)
  }

  const savedKey = value?.effort ? routeKey(value) : null
  const savedAgent = value ? (isTuiAgent(value.agent ?? 'pi') ? (value.agent ?? 'pi') : 'pi') : null

  const entries: AgentPickerEntry[] = [...grouped.entries()].map(([agent, routes]) => {
    const labelCounts = new Map<string, number>()
    for (const route of routes) {
      const label = route.label || unlistedModelLabel(route.agent ?? 'pi', route.model)
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
    }
    return {
      agent,
      label: formatAgentTypeLabel(agent),
      rows: [{ kind: 'cli', agent }],
      surfaces: ['terminal'],
      defaultSurface: 'terminal',
      terminal: {},
      structured: {},
      catalog: {
        origin: 'probe',
        fetchedAt: 0,
        models: routes.map((route) => {
          const label = route.label || unlistedModelLabel(route.agent ?? 'pi', route.model)
          const duplicateLabel = (labelCounts.get(label) ?? 0) > 1
          return {
            id: routeKey(route),
            label,
            isDefault: false,
            description: duplicateLabel ? route.provider : undefined,
            efforts: route.efforts ?? [],
            ...(route.defaultEffort ? { defaultEffort: route.defaultEffort } : {})
          }
        })
      },
      catalogRead: 'settled',
      coherentCatalog: true,
      textGeneration: {
        modelInArguments: false,
        effortInArguments: false,
        modelArgumentsUnrecognized: false,
        effortArgumentsUnrecognized: false,
        effortInModel: false,
        effortByModel:
          savedKey && value?.effort && savedAgent === agent ? { [savedKey]: value.effort } : {}
      }
    }
  })

  return { entries, routeByKey }
}

export function ModelChoice({
  labels,
  state,
  change,
  disabled
}: {
  labels: ProcessingLabels
  state: WorldProcessingState
  change: (value: ExtractionChoice) => void
  disabled: boolean
}): React.JSX.Element {
  const { choices, preference: value } = state
  const [open, setOpen] = useState(false)
  const draftScope = useAgentPickerDraftScope(open)
  const matchedChoice = value ? choices.find((row) => routeKey(row) === routeKey(value)) : undefined
  const lost = Boolean(
    value &&
    (!matchedChoice ||
      (value.effort !== undefined &&
        !matchedChoice.efforts?.some((option) => option.value === value.effort)))
  )
  const { entries, routeByKey } = buildWorldModelPickerData(choices, value)

  const selectedAgentRaw = value?.agent ?? 'pi'
  const selectedAgent: TuiAgent | null =
    value && isTuiAgent(selectedAgentRaw) ? selectedAgentRaw : value ? 'pi' : null
  const pickerValue: AgentPickerDraft | undefined =
    value && selectedAgent
      ? {
          agent: selectedAgent,
          surface: 'terminal',
          choices: {
            model: routeKey(value),
            ...(value.effort ? { options: { effort: value.effort } } : {})
          }
        }
      : undefined

  const modelLabel = value
    ? value.label || unlistedModelLabel(value.agent ?? 'pi', value.model)
    : undefined
  const effortOption = value?.effort
    ? matchedChoice?.efforts?.find((option) => option.value === value.effort)
    : undefined
  const { mode = 'unset' } = state
  const unavailable = mode === 'model' && (state.status === 'unavailable' || lost || !value)
  const triggerLabel = unavailable
    ? labels.unavailable
    : mode === 'model'
      ? formatAgentTypeLabel(value?.agent ?? 'pi')
      : labels[mode]
  const triggerDetail = value?.effort
    ? `${modelLabel} · ${effortOption?.label ?? value.effort}`
    : modelLabel
  const hint = unavailable
    ? state.reason === 'host'
      ? labels.host
      : state.reason === 'account'
        ? labels.account
        : labels.model
    : state.needsBackgroundApproval
      ? labels.approveBackground
      : labels.hints[mode]

  const modes = (
    <div className="shrink-0 border-t border-border p-1">
      {!entries.length && (
        <p className="px-2 py-1.5 text-xs text-muted-foreground">{labels.connect}</p>
      )}
      {(['unset', 'chat'] as const).map((option) => {
        const selected = mode === option
        return (
          <div
            key={option}
            data-current={selected}
            className="rounded-md data-[current=true]:bg-accent"
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled}
              aria-pressed={selected}
              className="w-full justify-start"
              onClick={() => {
                change(option)
                setOpen(false)
              }}
            >
              {labels[option]}
            </Button>
          </div>
        )
      })}
    </div>
  )
  return (
    <div className="min-w-0 space-y-2">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={disabled}
            aria-label={[labels.choice, triggerLabel, triggerDetail].filter(Boolean).join(' · ')}
            data-world-model-trigger="true"
            className="w-full min-w-0 justify-between"
          >
            <AgentLaunchPickerTriggerLabel
              icon={
                !unavailable && selectedAgent ? (
                  <AgentVariantIcon agent={selectedAgent} size={14} />
                ) : null
              }
              label={triggerLabel}
              detail={triggerDetail}
              muted={mode === 'unset'}
            />
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          tone="panel"
          align="start"
          className="w-[min(26rem,var(--radix-popover-content-available-width))] overflow-hidden"
        >
          {open && entries.length > 0 ? (
            <AgentLaunchPickerDropdown
              entries={entries}
              agent={selectedAgent}
              value={pickerValue}
              draftScope={draftScope}
              disabled={disabled}
              selectAgentOnTab
              browseOnTab
              variant="switcher"
              inPopover
              effortDefault={false}
              hideUnavailableEffort
              onPaneChange={() => {}}
              onClose={() => setOpen(false)}
              onPick={(_agent, draft) => {
                const pickedKey = draft?.choices.model
                if (!pickedKey) {
                  return
                }
                const chosen = routeByKey.get(pickedKey)
                if (chosen) {
                  const pickedEffort = draft?.choices.options?.effort
                  const validEffort =
                    pickedEffort && chosen.efforts?.some((option) => option.value === pickedEffort)
                      ? pickedEffort
                      : undefined
                  change(validEffort ? { ...chosen, effort: validEffort } : chosen)
                  if (!chosen.efforts?.length) {
                    setOpen(false)
                  }
                }
              }}
              footer={modes}
            />
          ) : (
            modes
          )}
        </PopoverContent>
      </Popover>
      <p className="text-2xs text-muted-foreground">{hint}</p>
    </div>
  )
}
