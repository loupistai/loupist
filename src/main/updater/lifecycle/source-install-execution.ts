import { app, BaseWindow } from 'electron'
import { homedir } from 'node:os'
import { lifecycle, bounded, LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import { isInstalledBundleReplaced } from '../../startup/quit/installed-bundle-replacement'
import {
  UpdaterMacInstallPreflight,
  remainingMacInstances
} from '../mac-install/updater-mac-install-preflight'
import { getMacUpdateRunningInstances } from '../mac-install/macos-update-running-instances'
import { describeMacUpdateBlockers } from '../mac-install/mac-browser-sidecar-recovery'
import { configureMacShipItScheduling } from '../mac-install/macos-shipit-scheduling'
import { macCoordinationRoot } from '../../../shared/remote-runtime/serve-supervisor/serve-bundle-coordination'
import {
  commitServeSupervisorPark,
  parkServeSupervisorsForInstall,
  releaseServeSupervisorPark
} from './serve-supervisor-install-park'
import { captureUpdateConsent, registerSessionImpacts, type ConsentHooks } from './update-consent'
import { traceLifecycle } from './update-trace'
import type { DownloadedUpdate } from '../mac-install/consent-staging'
import * as installerSessionRelease from './updater-installer-session-release'
import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'
import { runWithLaunchPath } from '../../startup/shell-environment/hydrate-shell-path'
import { prepareLoupistShipItStaging } from '../mac-install/shipit-leftover-recovery'
import { ReleaseSession } from './release-session'
import { updateStatus } from '../../../shared/loupist/updates'
import type {
  ExpectedInstallArtifact,
  ReleaseSessionOptions,
  RestartDiagnostics,
  ReviewInterruptions
} from './release-source'

export abstract class SourceInstallExecution extends UpdaterMacInstallPreflight {
  useReleaseSource(options: Omit<ReleaseSessionOptions, 'restart'>, hooks: ConsentHooks) {
    this.consentOnly = true
    const detach = registerSessionImpacts(hooks)
    const session = new ReleaseSession({
      ...options,
      publish: (state) => {
        this.sendStatus(updateStatus(state), { force: true })
        options.publish(state)
      },
      restart:
        options.channel === 'mac'
          ? (update, review, expected, diagnostics) =>
              this.installVerifiedRelease(update, hooks, review, expected, diagnostics)
          : undefined
    })
    app.once('will-quit', () => {
      detach()
      session.stop()
    })
    return session
  }

  private async installVerifiedRelease(
    update: DownloadedUpdate,
    hooks: ConsentHooks,
    review: ReviewInterruptions,
    expected?: ExpectedInstallArtifact,
    diagnostics?: RestartDiagnostics
  ): Promise<void> {
    if (!this.consentOnly || this.quitAndInstallInProgress || this.updateInstallCommitted) {
      throw new LifecycleError('busy')
    }
    if (
      !update.version ||
      (expected &&
        (update.version !== expected.version ||
          (expected.digest !== undefined &&
            update.digest !== undefined &&
            update.digest !== expected.digest)))
    ) {
      throw new LifecycleError('artifact')
    }
    const handoff = hooks.handoff(update.version, update.digest ?? expected?.digest)
    this.quitAndInstallInProgress = true
    let consent: ReturnType<typeof captureUpdateConsent> | undefined
    let parks: ReturnType<typeof lifecycle.prepare> = []
    let reopen: (() => void) | undefined
    let releaseShipItOwner: (() => Promise<void>) | undefined
    let parkedServe = false
    let requested = false
    let submitted = false
    let nativeQuitInvoked = false
    let failed: LifecycleError | undefined
    let reserved = false
    const preflight = async (fast: boolean) => {
      if (await isInstalledBundleReplaced()) {
        throw new LifecycleError('replaced')
      }
      await (fast && hooks.verifyHostFast ? hooks.verifyHostFast() : hooks.verifyHost())
      const pids = await remainingMacInstances().catch((cause) => {
        throw new LifecycleError('probe', cause)
      })
      if (fast) {
        if (parkedServe) {
          await commitServeSupervisorPark(() => getMacUpdateRunningInstances()).catch((cause) => {
            throw new LifecycleError('instance', cause)
          })
        } else if (pids.length > 0) {
          throw new LifecycleError('instance')
        }
        return
      }
      const park = await parkServeSupervisorsForInstall(process.execPath, pids, {
        macUserDataRoot: macCoordinationRoot(homedir()),
        listBlockers: () => getMacUpdateRunningInstances()
      })
      if (park.kind === 'parked') {
        parkedServe = true
        return
      }
      if (park.pids.length > 0) {
        const blockers = await describeMacUpdateBlockers(process.execPath, park.pids).catch(() =>
          park.pids.map((pid) => ({ pid, kind: 'unknown' as const }))
        )
        diagnostics?.onBlockers?.(blockers)
        diagnostics?.onStage?.({
          stage: 'preflight',
          reason: 'instance',
          blockerKinds: blockers.map((blocker) => blocker.kind)
        })
        traceLifecycle('instance', blockers.length)
        throw new LifecycleError('instance')
      }
    }
    try {
      lifecycle.assertOpen()
      lifecycle.assertSafe('manual-update')
      consent = captureUpdateConsent()
      diagnostics?.onStage?.({ stage: 'preflight' })
      await preflight(false)
      if (!(await consent.review(review))) {
        traceLifecycle('cancelled')
        return
      }
      lifecycle.reserve('manual-update')
      reserved = true
      this.quittingForUpdate = true
      configureMacShipItScheduling()
      diagnostics?.onStage?.({ stage: 'shipit' })
      const shipItPrep = await prepareLoupistShipItStaging({ registerOwner: true })
      if (shipItPrep?.outcome === 'skipped') {
        diagnostics?.onStage?.({ stage: 'shipit', reason: shipItPrep.reason })
        if (shipItPrep.reason === 'installer-running' || shipItPrep.reason === 'owner-live') {
          throw new LifecycleError('shipit')
        }
      } else if (shipItPrep?.outcome === 'failed') {
        diagnostics?.onStage?.({ stage: 'shipit', errno: shipItPrep.errno })
      }
      releaseShipItOwner = shipItPrep?.releaseOwner
      // Do not freeze renderer input (document.body.inert) during slow ZIP hashing or Squirrel staging.
      await update.stage(
        async () => {
          consent?.validate()
          if (await isInstalledBundleReplaced()) {
            throw new LifecycleError('replaced')
          }
          requested = true
          diagnostics?.onStage?.({ stage: 'handoff' })
          await handoff('requested').catch((cause) => {
            throw new LifecycleError('handoff', cause)
          })
          diagnostics?.onStage?.({ stage: 'stage' })
        },
        () => {
          consent?.validate()
          submitted = true
          diagnostics?.onStage?.({ stage: 'stage', submitted: true })
          traceLifecycle('submitted')
        },
        { timeoutMs: diagnostics?.installOnQuit ? 15_000 : 120_000 }
      )
      // Final brief checkpoint only after Squirrel verified readiness.
      diagnostics?.onStage?.({ stage: 'checkpoint', submitted: true })
      lifecycle.assertSafe('manual-update')
      consent.validate()
      await consent.recheck()
      await consent.checkpoint()
      await bounded(hooks.settled(), 5000, 'saving')
      await bounded(hooks.preserveState(), 30000, 'saving').catch((cause) => {
        throw new LifecycleError('saving', cause)
      })
      parks = lifecycle.prepare()
      for (const park of parks) {
        try {
          await park.stop()
        } catch (cause) {
          throw new LifecycleError('parking', cause)
        }
      }
      await preflight(true)
      reopen = await hooks.sealWrites()
      installerSessionRelease.freezeWindowListForInstaller()
      diagnostics?.onStage?.({ stage: 'commit', submitted: true })
      this.quitAndInstallNativeInvoked = true
      this.commitInFlightInstall()
      lifecycle.commit()
      await bounded(handoff('ready'), 500, 'handoff').catch(() => traceLifecycle('handoff'))
      traceLifecycle('committed')
      try {
        installerSessionRelease.releaseSessionsForInstaller()
      } catch (error) {
        this.recordPostCommitCleanupFailure(error)
      }
      // Electron 45 retains an observer if quitAndInstall sees a nonempty native window list.
      for (const win of BaseWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          try {
            win.destroy()
          } catch (error) {
            this.recordPostCommitCleanupFailure(error)
          }
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve))
      nativeQuitInvoked = true
      runWithLaunchPath(() => update.quitAndInstall())
    } catch (error) {
      if (this.updateInstallCommitted) {
        this.recordPostCommitCleanupFailure(error)
        await bounded(handoff('uncertain'), 500, 'handoff').catch(() => traceLifecycle('handoff'))
        traceLifecycle('uncertain')
        if (!nativeQuitInvoked) {
          try {
            nativeQuitInvoked = true
            runWithLaunchPath(() => update.quitAndInstall())
            return
          } catch (quitError) {
            this.recordPostCommitCleanupFailure(quitError)
          }
        }
        app.quit()
        return
      }
      let stillUncertain = submitted
      if (submitted) {
        const sweep = await prepareLoupistShipItStaging({ registerOwner: false })
        if (sweep?.outcome === 'clean' || sweep?.outcome === 'recovered') {
          stillUncertain = false
        }
      }
      if (requested && !stillUncertain) {
        await bounded(handoff('rollback'), 1000, 'handoff').catch(() => traceLifecycle('handoff'))
      }
      if (stillUncertain) {
        await bounded(handoff('uncertain'), 1000, 'handoff').catch(() => traceLifecycle('handoff'))
        failed = new LifecycleError('uncertain', error)
      } else {
        failed = error instanceof LifecycleError ? error : new LifecycleError('unexpected', error)
      }
    } finally {
      if (!this.updateInstallCommitted) {
        reopen?.()
        if (parkedServe) {
          await releaseServeSupervisorPark().catch(() => undefined)
        }
        await releaseShipItOwner?.().catch(() => undefined)
        if (reserved) {
          installerSessionRelease.resumeWindowListAfterInstallerAbort()
          lifecycle.release()
        }
        consent?.rollback()
        this.quittingForUpdate = false
        try {
          const restored = await Promise.allSettled(parks.map((p) => p.resume()))
          if (restored.some((r) => r.status === 'rejected')) {
            traceLifecycle('restore')
            if (failed?.code !== 'artifact' && failed?.code !== 'uncertain') {
              failed = new LifecycleError('restore', failed)
            }
          }
          if (reserved) {
            traceLifecycle('rollback')
          }
        } finally {
          this.quitAndInstallInProgress = false
        }
      }
    }
    if (failed) {
      throw failed
    }
  }

  protected recordPostCommitCleanupFailure(error: unknown): void {
    recordUpdaterLifecycle(
      'post_commit_cleanup_failed',
      { errorType: error instanceof Error ? error.name : typeof error },
      {
        level: 'warn',
        message: 'Update install cleanup failed after commit; install already applied'
      }
    )
  }

  protected abstract commitInFlightInstall(): void
}
