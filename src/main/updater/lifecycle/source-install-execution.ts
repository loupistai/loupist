import { app, BaseWindow } from 'electron'
import { lifecycle, bounded, LifecycleError } from '../../core-desktop/lifecycle-coordinator'
import { isInstalledBundleReplaced } from '../../startup/quit/installed-bundle-replacement'
import {
  UpdaterMacInstallPreflight,
  remainingMacInstances
} from '../mac-install/updater-mac-install-preflight'
import { describeMacUpdateBlockers } from '../mac-install/mac-browser-sidecar-recovery'
import { configureMacShipItScheduling } from '../mac-install/macos-shipit-scheduling'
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
          ? (update, review, expected) =>
              this.installVerifiedRelease(update, hooks, review, expected)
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
    expected?: ExpectedInstallArtifact
  ): Promise<void> {
    if (!this.consentOnly || this.quitAndInstallInProgress || this.updateInstallCommitted) {
      throw new LifecycleError('busy')
    }
    if (!update.version) {
      throw new LifecycleError('artifact')
    }
    if (
      expected &&
      (update.version !== expected.version ||
        (expected.digest !== undefined &&
          update.digest !== undefined &&
          update.digest !== expected.digest))
    ) {
      throw new LifecycleError('artifact')
    }
    const handoff = hooks.handoff(update.version, update.digest ?? expected?.digest)
    this.quitAndInstallInProgress = true
    let consent: ReturnType<typeof captureUpdateConsent> | undefined
    let parks: ReturnType<typeof lifecycle.prepare> = []
    let reopen: (() => void) | undefined
    let releaseShipItOwner: (() => Promise<void>) | undefined
    let requested = false
    let submitted = false
    let nativeQuitInvoked = false
    let failed: LifecycleError | undefined
    let reserved = false
    const preflight = async () => {
      if (await isInstalledBundleReplaced()) {
        throw new LifecycleError('replaced')
      }
      await hooks.verifyHost()
      const pids = await remainingMacInstances().catch((cause) => {
        throw new LifecycleError('probe', cause)
      })
      if (pids.length) {
        const blockers = await describeMacUpdateBlockers(process.execPath, pids).catch(
          () => undefined
        )
        traceLifecycle('instance', blockers?.length ?? pids.length)
        throw new LifecycleError('instance')
      }
    }
    try {
      lifecycle.assertOpen()
      lifecycle.assertSafe('manual-update')
      consent = captureUpdateConsent()
      await preflight()
      if (!(await consent.review(review))) {
        traceLifecycle('cancelled')
        return
      }
      lifecycle.reserve('manual-update')
      reserved = true
      this.quittingForUpdate = true
      await bounded(hooks.settled(), 5000, 'saving')
      await consent.checkpoint()
      await bounded(hooks.preserveState(), 30000, 'saving').catch((cause) => {
        throw new LifecycleError('saving', cause)
      })
      configureMacShipItScheduling()
      const shipItPrep = await prepareLoupistShipItStaging({ registerOwner: true })
      if (shipItPrep?.outcome === 'skipped' && shipItPrep.reason === 'installer-running') {
        throw new LifecycleError('shipit')
      }
      if (shipItPrep?.outcome === 'skipped' && shipItPrep.reason === 'owner-live') {
        throw new LifecycleError('shipit')
      }
      releaseShipItOwner = shipItPrep?.releaseOwner
      await update.stage(
        async () => {
          consent?.validate()
          parks = lifecycle.prepare()
          for (const park of parks) {
            try {
              await park.stop()
            } catch (cause) {
              throw new LifecycleError('parking', cause)
            }
          }
          await preflight()
          reopen = await hooks.sealWrites()
          installerSessionRelease.freezeWindowListForInstaller()
          await consent?.recheck()
          requested = true
          await handoff('requested').catch((cause) => {
            throw new LifecycleError('handoff', cause)
          })
        },
        () => {
          consent?.validate()
          submitted = true
          traceLifecycle('submitted')
        }
      )
      // Squirrel may already own the replacement. No further veto or approval is safe.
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
      if (requested && !submitted) {
        await bounded(handoff('rollback'), 1000, 'handoff').catch(() => traceLifecycle('handoff'))
      }
      if (submitted) {
        await bounded(handoff('uncertain'), 1000, 'handoff').catch(() => traceLifecycle('handoff'))
        failed = new LifecycleError('uncertain', error)
      } else {
        failed = error instanceof LifecycleError ? error : new LifecycleError('unexpected', error)
      }
    } finally {
      if (!this.updateInstallCommitted) {
        reopen?.()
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
            if (!submitted && failed?.code !== 'artifact') {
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
