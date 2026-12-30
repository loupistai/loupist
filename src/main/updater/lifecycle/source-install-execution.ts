import { app, BaseWindow } from 'electron'
import { lifecycle, bounded, LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import { isInstalledBundleReplaced } from '../../startup/quit/installed-bundle-replacement'
import { UpdaterMacInstallPreflight } from '../mac-install/updater-mac-install-preflight'
import { configureMacShipItScheduling } from '../mac-install/macos-shipit-scheduling'
import { releaseServeSupervisorPark } from './serve-supervisor-install-park'
import { captureUpdateConsent, registerSessionImpacts, type ConsentHooks } from './update-consent'
import { traceLifecycle } from './update-trace'
import {
  attachOwnerToUnsettledAttempt,
  type DownloadedUpdate
} from '../mac-install/consent-staging'
import * as installerSessionRelease from './updater-installer-session-release'
import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'
import { runWithLaunchPath } from '../../startup/shell-environment/hydrate-shell-path'
import { prepareLoupistShipItStaging } from '../mac-install/shipit-leftover-recovery'
import {
  parkOrRefuseMacInstallBlockers,
  resolveMacStageTimeoutMs,
  verifyMacFastPreflight,
  verifyMacInstallHost
} from './mac-install-preflight-park'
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
          (expected.digest !== undefined && update.digest !== expected.digest)))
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
    let nativeAccepted = false
    let nativeQuitInvoked = false
    let failed: LifecycleError | undefined
    let reserved = false
    try {
      lifecycle.assertOpen()
      lifecycle.assertSafe('manual-update')
      consent = captureUpdateConsent()
      diagnostics?.onStage?.({ stage: 'preflight' })
      await verifyMacInstallHost(hooks, false)
      // Review before starting the 2-minute serve-supervisor park timer.
      if (!(await consent.review(review))) {
        traceLifecycle('cancelled')
        return
      }
      parkedServe = await parkOrRefuseMacInstallBlockers(diagnostics)
      lifecycle.reserve('manual-update')
      reserved = true
      this.quittingForUpdate = true
      configureMacShipItScheduling()
      diagnostics?.onStage?.({ stage: 'shipit' })
      const shipItPrep = await prepareLoupistShipItStaging({ registerOwner: true })
      if (shipItPrep) {
        if (
          shipItPrep.outcome === 'skipped' ||
          shipItPrep.outcome === 'failed' ||
          !shipItPrep.releaseOwner
        ) {
          diagnostics?.onStage?.({
            stage: 'shipit',
            reason: shipItPrep.reason,
            errno: shipItPrep.errno
          })
          throw new LifecycleError('shipit')
        }
        if (shipItPrep.outcome === 'cleanup-failed') {
          diagnostics?.onStage?.({ stage: 'shipit', errno: shipItPrep.errno })
        }
        releaseShipItOwner = shipItPrep.releaseOwner
      }
      lifecycle.assertSafe('manual-update')
      consent.validate()
      await consent.recheck()
      const stageTimeoutMs = resolveMacStageTimeoutMs(parkedServe, diagnostics?.installOnQuit)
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
          diagnostics?.onStage?.({ stage: 'stage', submitted: true })
          traceLifecycle('submitted')
        },
        { timeoutMs: stageTimeoutMs }
      )
      nativeAccepted = true
      // Brief final checkpoint only after Squirrel verified readiness.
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
      await verifyMacInstallHost(hooks, true)
      await verifyMacFastPreflight(parkedServe)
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
      const indeterminate =
        nativeAccepted || (error instanceof LifecycleError && error.code === 'uncertain')
      if (nativeAccepted) {
        update.dispose?.()
      }
      if (indeterminate) {
        await bounded(handoff('uncertain'), 1000, 'handoff').catch(() => traceLifecycle('handoff'))
        if (
          releaseShipItOwner &&
          update.native &&
          attachOwnerToUnsettledAttempt(update.native, releaseShipItOwner)
        ) {
          releaseShipItOwner = undefined
        }
        failed = new LifecycleError('uncertain', error)
      } else {
        if (requested) {
          await bounded(handoff('rollback'), 1000, 'handoff').catch(() => traceLifecycle('handoff'))
        }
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
