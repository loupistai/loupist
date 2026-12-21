import { useCallback, useEffect, useRef, useState } from 'react'
import { AUTOMATIONS_CHANGED_EVENT } from '@/components/automations/events/automations-changed-window-event'
import {
  isAutomationNotFoundError,
  listRecentAutomationRunsForTarget,
  showAutomationForTarget,
  type AutomationHostTarget
} from '@/components/automations/hosts/automation-host-client'
import type { Automation } from '../../../../shared/automations/automation-definition'
import type { AutomationRun } from '../../../../shared/automations/history/automation-run'

export const AUTOMATION_CARD_RECENT_RUNS = 3

export type AutomationCardDetails =
  | { status: 'loading' }
  | { status: 'deleted' }
  | { status: 'error' }
  | { status: 'ready'; automation: Automation; runs: AutomationRun[] }

/** An opened card's automation and newest runs from its host; re-read when automations change, never polled. */
export function useAutomationCardDetails(
  /** The chat's host; null for this computer. */
  environmentId: string | null,
  automationId: string,
  limit = AUTOMATION_CARD_RECENT_RUNS
): {
  details: AutomationCardDetails
  reload: () => Promise<void>
  replace: (next: Automation) => void
} {
  const [details, setDetails] = useState<AutomationCardDetails>({
    status: 'loading'
  })
  const reads = useRef(0)
  const active = useRef(true)
  const load = useCallback(async (): Promise<void> => {
    if (!active.current) {
      return
    }
    // Only the latest read lands, so a slow earlier one cannot overwrite it.
    const read = ++reads.current
    const target: AutomationHostTarget =
      environmentId === null ? { kind: 'local' } : { kind: 'environment', environmentId }
    try {
      const [automation, runs] = await Promise.all([
        showAutomationForTarget(target, automationId),
        listRecentAutomationRunsForTarget(target, automationId, limit)
      ])
      if (active.current && read === reads.current) {
        setDetails({ status: 'ready', automation, runs })
      }
    } catch (error) {
      if (active.current && read === reads.current) {
        setDetails({
          status: isAutomationNotFoundError(error) ? 'deleted' : 'error'
        })
      }
    }
  }, [automationId, environmentId, limit])

  useEffect(() => {
    active.current = true
    void load()
    const reload = (): void => void load()
    window.addEventListener(AUTOMATIONS_CHANGED_EVENT, reload)
    return () => {
      active.current = false
      window.removeEventListener(AUTOMATIONS_CHANGED_EVENT, reload)
      // Nothing lands after the card closes.
      reads.current += 1
    }
  }, [load])

  const replace = useCallback(
    (next: Automation) => {
      if (!active.current || next.id !== automationId) {
        return
      }
      setDetails((current) =>
        current.status === 'ready' &&
        current.automation.id === next.id &&
        next.updatedAt >= current.automation.updatedAt
          ? { ...current, automation: next }
          : current
      )
    },
    [automationId]
  )
  return { details, reload: load, replace }
}
