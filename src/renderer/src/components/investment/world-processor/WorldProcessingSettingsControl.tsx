import { useEffect, useRef, useState } from 'react'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import type { WorldProcessingState } from '../../../../../shared/world-processing'
import { LoadingSpinner } from '../../ui/LoadingSpinner'
import { WorldSetup } from '../WorldSetup'
import { useProcessingLabels } from './labels'
import { ModelChoice, sameModel, type ExtractionChoice } from './Settings'

function isWorldProcessingState(value: unknown): value is WorldProcessingState {
  return (
    typeof value === 'object' &&
    value !== null &&
    'choices' in value &&
    Array.isArray(value.choices) &&
    'preference' in value &&
    'status' in value
  )
}

export function WorldProcessingSettingsControl({
  workspace
}: {
  workspace: string
}): React.JSX.Element | null {
  const labels = useProcessingLabels()
  const api = window.api?.loupist
  const selector = workspace ? `id:${workspace}` : ''
  const [state, setState] = useState<WorldProcessingState>()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const latest = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!api || !selector) {
      return
    }
    let mounted = true
    setState(undefined)
    const refresh = () => {
      const request = createNonSecureContextUuid()
      latest.current = request
      void api
        .knowledge({
          selector,
          action: 'world',
          verb: 'models',
          requestId: request
        })
        .then((next) => {
          if (!mounted || latest.current !== request) {
            return
          }
          setState(next)
          setNote('')
        })
        .catch(() => {
          if (mounted && latest.current === request) {
            setState({
              world: 'unavailable',
              revision: '',
              choices: [],
              preference: null,
              status: 'unavailable'
            })
          }
        })
    }
    refresh()
    const unsubscribe = api.subscribe((notice) => {
      if (
        notice.domain === 'knowledge' &&
        !notice.chatKnowledge &&
        notice.workspace === workspace
      ) {
        refresh()
      }
    })
    return () => {
      mounted = false
      unsubscribe()
    }
  }, [api, selector, workspace])

  if (!api || !selector) {
    return null
  }

  if (!state) {
    return (
      <p className="flex h-7 items-center gap-2 text-2xs text-muted-foreground" aria-busy="true">
        <LoadingSpinner className="size-3.5" />
        {labels.sectionTitle}
      </p>
    )
  }

  if (state.world && state.world !== 'ready' && state.world !== 'empty') {
    return <WorldSetup key={workspace} workspace={workspace} state={state.world} />
  }

  const handleChange = (choice: ExtractionChoice) => {
    const direct = typeof choice === 'string'
    if (
      direct
        ? choice === state.mode
        : !state.needsBackgroundApproval &&
          state.status !== 'unavailable' &&
          state.preference &&
          sameModel(choice, state.preference)
    ) {
      return
    }
    latest.current = undefined
    setBusy(true)
    setNote('')
    void api
      .knowledge({
        selector,
        action: 'world',
        verb: 'configure',
        agent: direct ? choice : (choice.agent ?? 'pi'),
        model: direct ? choice : (choice.option ?? choice.model),
        ...(!direct && choice.effort ? { effort: choice.effort } : {}),
        requestId: createNonSecureContextUuid()
      })
      .then((updated) => {
        if (isWorldProcessingState(updated)) {
          setState(updated)
        }
      })
      .catch(() => setNote(labels.stale))
      .finally(() => {
        setBusy(false)
      })
  }

  return (
    <div data-world-processing-settings="true" className="min-w-0 space-y-2">
      <p className="text-2xs font-medium text-muted-foreground">{labels.sectionTitle}</p>
      <ModelChoice labels={labels} state={state} change={handleChange} disabled={busy} />
      {note ? (
        <p role="alert" className="text-2xs text-destructive">
          {note}
        </p>
      ) : null}
    </div>
  )
}
