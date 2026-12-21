import { onAutomationEdit } from './automation-background'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import type { mainProcessState } from '../startup/main-process-state'
import { isFinalAutomationRunStatus } from '../../shared/automations/history/automation-run'
import {
  localAutomationControlTarget,
  updateLocalAutomationControl
} from '../persistence/loading-store/automation-state/automation-local-controls'
import { focused } from './desktop-controls'
import { requireThat } from './contract'
import { canProgramLogin, registerAutomationLifetime, setProgramLogin } from './program-lifetime'
import { admitOperation } from './write-barrier'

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
    active,
    (backgroundOnly) =>
      current() &&
      state.store
        ?.listAutomationRuns()
        .some(
          (run) =>
            (!backgroundOnly || run.backgroundApproved) && !isFinalAutomationRunStatus(run.status)
        ) === true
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
    admitOperation(async () => {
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
      const automation = localAutomationControlTarget(store, id)
      if (enabled === undefined && retryUnavailable === undefined && !reviewedRunId) {
        return canProgramLogin()
      }
      requireThat(
        !writing &&
          [enabled, retryUnavailable, reviewedRunId].filter((value) => value !== undefined)
            .length === 1 &&
          (enabled === undefined || canProgramLogin()) &&
          (!enabled || automation.enabled) &&
          automation.updatedAt === updatedAt,
        'stale'
      )
      if (enabled) {
        focused()
      }
      writing = true
      try {
        if (enabled) {
          await setProgramLogin(true, 'automations')
          requireThat(
            state.store === store && current() && trusted(event) && canProgramLogin(),
            'stale'
          )
          focused()
        }
        await updateLocalAutomationControl(
          store,
          automation,
          reviewedRunId
            ? { reviewedRunId }
            : retryUnavailable !== undefined
              ? { retryUnavailable }
              : { runInBackground: enabled === true }
        )
        if (state.store === store && current()) {
          state.core.automations?.publishAutomationsChanged({
            reason: reviewedRunId ? 'run' : 'definition'
          })
        }
        return retryUnavailable ?? enabled ?? true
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
