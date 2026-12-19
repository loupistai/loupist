import { onAutomationEdit } from './automation-background'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import type { mainProcessState } from '../startup/main-process-state'
import { isFinalAutomationRunStatus } from '../../shared/automations/history/automation-run'
import { replaceAutomationRunById } from '../persistence/loading-store/automation-state/automation-runs-change-tracker'
import {
  getAutomationDefinitionOperations,
  getAutomationRunOperations
} from '../persistence/loading-store/automation-state/automation-persistence'
import { focused } from './desktop-controls'
import { requireThat } from './contract'
import { canProgramLogin, registerAutomationLifetime, setProgramLogin } from './program-lifetime'
import { admitWork } from './updates/drain'
import { definitionHash } from '../automations/run-history/run-identity'

const channel = 'loupist:automationBackground'

export function registerBackgroundAutomations(
  state: typeof mainProcessState,
  current: () => boolean,
  trusted: (event: IpcMainInvokeEvent) => boolean
) {
  const active = () =>
    current() &&
    state.store
      ?.listAutomations()
      .some(
        (a) =>
          a.runInBackground === true &&
          a.enabled &&
          !a.bot &&
          !a.once &&
          a.executionTargetType === 'local' &&
          a.schedulerOwner === 'local_host_service'
      ) === true
  const release = registerAutomationLifetime(
    () =>
      active() ||
      (current() &&
        state.store
          ?.listAutomationRuns()
          .some((run) => run.backgroundApproved && !isFinalAutomationRunStatus(run.status)) ===
          true)
  )
  let writing = false
  const sync = async () => {
    if (canProgramLogin() && current() && !active()) {
      await setProgramLogin(false, 'automations')
    }
  }
  const releaseUpdates = onAutomationEdit(() => {
    if (!writing) {
      void sync().catch(() =>
        console.warn('[Loupist] Could not remove the automation login entry.')
      )
    }
  })
  ipcMain.handle(channel, (event, input) =>
    admitWork(async () => {
      const { id, updatedAt, enabled, retryUnavailable, reviewedRunId } = z
        .strictObject({
          id: z.string().min(1).max(256),
          updatedAt: z.number(),
          enabled: z.boolean().optional(),
          retryUnavailable: z.boolean().optional(),
          reviewedRunId: z.string().min(1).max(256).optional()
        })
        .parse(input)
      const store = state.store
      requireThat(store && current() && trusted(event), 'denied')
      const read = () => {
        const a = store.listAutomations().find((a) => a.id === id)
        requireThat(
          a &&
            a.executionTargetType === 'local' &&
            a.schedulerOwner === 'local_host_service' &&
            !a.bot &&
            !a.once,
          'denied'
        )
        return a
      }
      const automation = read()
      if (enabled === undefined && retryUnavailable === undefined && !reviewedRunId) {
        return canProgramLogin()
      }
      const retry = retryUnavailable !== undefined
      requireThat(
        !writing &&
          (reviewedRunId
            ? !retry && enabled === undefined
            : retry
              ? enabled === undefined
              : canProgramLogin()) &&
          automation.updatedAt === updatedAt,
        'stale'
      )
      const check = () => {
        focused()
        requireThat(
          state.store === store &&
            current() &&
            trusted(event) &&
            (reviewedRunId || retry || canProgramLogin()) &&
            definitionHash(read()) === definitionHash(automation) &&
            (!enabled || automation.enabled),
          'stale'
        )
        store.assertAutomationOwnerFence({
          id,
          expectedOwner: { selector: { kind: 'self' } },
          operation: 'execute'
        })
      }
      check()
      writing = true
      try {
        if (reviewedRunId) {
          const ops = getAutomationRunOperations(store)
          const prev = ops.state.automationRuns
          const run = prev?.find((r) => r.automationId === id && r.id === reviewedRunId)
          requireThat(
            run?.unconfirmed && !run.reviewedAt && isFinalAutomationRunStatus(run.status),
            'stale'
          )
          const { nextRuns, delta } = replaceAutomationRunById(prev, reviewedRunId, {
            ...run,
            reviewedAt: Date.now()
          })
          ops.state.automationRuns = nextRuns
          ops.recordAutomationRunsDelta?.(delta, prev, nextRuns)
          ops.flush({ touchedAutomations: false })
          await store.flushPendingOrThrowAsync({ trackedOnly: true })
          state.core.automations?.publishAutomationsChanged({ reason: 'run' })
          return true
        }
        if (enabled) {
          await setProgramLogin(true, 'automations')
        }
        check()
        const { state: profile, flush } = getAutomationDefinitionOperations(store)
        profile.automations = profile.automations.map((a) =>
          a.id === id
            ? {
                ...a,
                ...(retry ? { retryUnavailable } : { runInBackground: enabled }),
                updatedAt: Date.now()
              }
            : a
        )
        flush()
        await store.flushPendingOrThrowAsync({ trackedOnly: true })
        state.core.automations?.publishAutomationsChanged({ reason: 'definition' })
        return retryUnavailable ?? enabled ?? false
      } finally {
        writing = false
        await sync()
      }
    })
  )
  return () => {
    release()
    releaseUpdates()
    ipcMain.removeHandler(channel)
  }
}
