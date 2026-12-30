import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const sha = (char: string) => char.repeat(64)
let tempRoot: string

beforeEach(async () => {
  tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'loupist-quit-park-')))
})

afterEach(async () => {
  vi.doUnmock('electron')
  vi.doUnmock('../../window/app-window-registry')
  vi.doUnmock('../program-mode')
  vi.doUnmock('../write-barrier')
  vi.doUnmock('./policy')
  vi.doUnmock('./rehearsal-policy')
  vi.doUnmock('./handoff')
  vi.doUnmock('./release-source')
  vi.doUnmock('../../updater/updater-service')
  vi.doUnmock('../../updater/updater-service-slot')
  vi.doUnmock('../../startup/main-window/lazy-open-main-window')
  vi.doUnmock('../../crash-reporting/process-exits/expected-teardown-state')
  vi.doUnmock('../../window/activation/foreground-activation-policy')
  vi.doUnmock('../../window/main-window/user-quit-window-close')
  vi.doUnmock('../../window/app-window-routing')
  vi.doUnmock('../../ipc/ui')
  vi.doUnmock('../../startup/quit/app-relaunch')
  vi.doUnmock('../../updater/mac-install/shipit-leftover-recovery')
  vi.doUnmock('../../updater/lifecycle/update-trace')
  vi.doUnmock('../../updater/lifecycle/update-consent')
  vi.doUnmock('../../updater/lifecycle/mac-install-preflight-park')
  vi.doUnmock('../../updater/mac-install/macos-shipit-scheduling')
  vi.doUnmock('../../updater/lifecycle/updater-installer-session-release')
  vi.doUnmock('../../updater/updater-lifecycle-diagnostics')
  vi.doUnmock('../../startup/shell-environment/hydrate-shell-path')
  vi.doUnmock('../../startup/quit/installed-bundle-replacement')
  vi.resetModules()
  await rm(tempRoot, { recursive: true, force: true })
})

it('preserves hard-safety blocker, clears armed flag before fallback quit, and skips idle retirement (P1.2)', async () => {
  vi.resetModules()
  const quitEvents: { prevented: boolean; armedFlagOnEntry: boolean }[] = []
  const refusedCodes: string[] = []
  let windowsOpen = true
  let isBackground = false
  let canRetire = false
  let idleCheck: (() => void) | undefined
  let restartCalls = 0
  let restartMode: 'fail-instance' | 'commit' = 'fail-instance'

  const appEmitter = new EventEmitter()
  const fakeWindow = {
    isDestroyed: () => false,
    close: () => {},
    webContents: {
      isDestroyed: () => false,
      send: (channel: string, code: string) => {
        if (channel === 'loupist-updates:refused') {
          refusedCodes.push(code)
        }
      }
    }
  }
  const desktopModRef: { isArmed?: () => boolean } = {}
  const appMock = Object.assign(appEmitter, {
    getPath: () => tempRoot,
    getVersion: () => '0.3.15',
    quit: () => {
      const event = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        }
      }
      const armedFlagOnEntry = desktopModRef.isArmed?.() ?? false
      appEmitter.emit('before-quit', event)
      quitEvents.push({ prevented: event.defaultPrevented, armedFlagOnEntry })
    }
  })

  vi.doMock('electron', () => ({
    app: appMock,
    BrowserWindow: { getFocusedWindow: () => null },
    BaseWindow: { getAllWindows: () => [] },
    ipcMain: { handle: () => {} },
    clipboard: { writeText: () => {} },
    powerMonitor: { on: () => {}, off: () => {} },
    shell: { openExternal: async () => {} }
  }))
  vi.doMock('../../window/app-window-registry', () => ({
    appWindows: () => (windowsOpen ? [{ window: fakeWindow }] : []),
    mainWindow: () => (windowsOpen ? fakeWindow : null),
    onAppWindowsChanged: () => () => {}
  }))
  vi.doMock('../program-mode', () => ({
    programMode: {
      hasBackground: () => isBackground,
      isBackground: () => isBackground,
      canRetire: () => canRetire,
      setBackground: async () => {},
      settled: async () => {}
    }
  }))
  vi.doMock('../write-barrier', () => ({
    sealWrites: async () => () => {},
    monitorIdle: (_enabled: () => boolean, check: () => void) => {
      idleCheck = check
      return () => {}
    }
  }))
  vi.doMock('./policy', () => ({
    desktopUpdatePolicy: async () => ({ channel: 'mac', canInstall: true, refusal: undefined })
  }))
  vi.doMock('./rehearsal-policy', () => ({
    rehearsalEnabled: async () => false
  }))
  vi.doMock('./handoff', () => ({
    reconcileUpdate: async () => undefined,
    updateHandoff: () => async () => {}
  }))
  vi.doMock('./release-source', () => ({
    LoupistReleaseFeedAdapter: class {
      async check() {
        return {
          release: {
            version: '0.3.16',
            mac: { sha256: sha('a'), size: 100, manifestSha256: sha('b') }
          }
        }
      }
      async open() {}
      async download(version: string) {
        return {
          version,
          digest: sha('a'),
          stage: async () => {},
          quitAndInstall: () => {}
        }
      }
      async verifyHost() {}
      async verifyHostFast() {}
    }
  }))
  vi.doMock('../../updater/updater-service-slot', () => ({
    isNativeUpdateInstallUnderWay: () => false,
    isQuittingForUpdate: () => false
  }))
  vi.doMock('../../startup/main-window/lazy-open-main-window', () => ({
    isMainWindowOpening: () => false
  }))
  vi.doMock('../../crash-reporting/process-exits/expected-teardown-state', () => ({
    isSystemSessionEnding: () => false
  }))
  vi.doMock('../../window/activation/foreground-activation-policy', () => ({
    applyBackgroundActivationPolicy: () => {}
  }))
  vi.doMock('../../window/main-window/user-quit-window-close', () => ({
    markUserQuitWindowClose: () => {}
  }))
  vi.doMock('../../window/app-window-routing', () => ({
    sendToMainWindow: () => {}
  }))
  vi.doMock('../../ipc/ui', () => ({
    isFullTrustUIRendererMainFrame: () => true
  }))
  vi.doMock('../../startup/quit/app-relaunch', () => ({
    restartApp: async () => {}
  }))
  vi.doMock('../../updater/mac-install/shipit-leftover-recovery', () => ({
    prepareLoupistShipItStaging: () => null,
    releaseThisProcessShipItOwners: async () => {}
  }))
  vi.doMock('../../updater/lifecycle/update-trace', () => ({
    traceLifecycle: () => {},
    flushLifecycleTrace: async () => {}
  }))

  const { lifecycle, LifecycleError } = await import('../../core-desktop/lifecycle-coordinator')
  const { ReleaseSession } = await import('../../updater/lifecycle/release-session')
  const { mainProcessState } = await import('../../startup/main-process-state')
  let activeSession: InstanceType<typeof ReleaseSession> | undefined

  vi.doMock('../../updater/updater-service', () => ({
    sourceUpdater: {
      useReleaseSource: (options: ConstructorParameters<typeof ReleaseSession>[0]) => {
        activeSession = new ReleaseSession({
          ...options,
          restart: async () => {
            restartCalls++
            if (restartMode === 'fail-instance') {
              throw new LifecycleError('instance')
            }
          }
        })
        return activeSession
      }
    }
  }))

  const desktopMod = await import('./desktop')
  desktopModRef.isArmed = desktopMod.isArmedInstallInProgress
  const { installProgramDesktopLifetime } = await import('../program-desktop')

  desktopMod.attachLoupistUpdates({
    serve: false,
    agents: () => [],
    preserveState: async () => {}
  })
  installProgramDesktopLifetime()
  await vi.waitFor(() => expect(activeSession).toBeDefined())
  if (!activeSession) {
    throw new Error('ReleaseSession was not initialized')
  }
  await activeSession.command('check')
  await activeSession.command('download', '0.3.16')
  await activeSession.command('install-on-quit', '0.3.16')
  expect(activeSession.hasArmedInstallOnQuit()).toBe(true)

  // (a) Hard-safety order-submit blocker vetoes quit and keeps the arm intact.
  const unregisterBlocker = lifecycle.register({
    inspect: () => [{ severity: 'hard-safety', code: 'order-submit' }]
  })
  appMock.quit()
  expect(quitEvents.at(-1)).toEqual({ prevented: true, armedFlagOnEntry: false })
  expect(refusedCodes).toEqual(['order-submit'])
  expect(restartCalls).toBe(0)
  expect(activeSession.hasArmedInstallOnQuit()).toBe(true)
  unregisterBlocker()

  // (b) Declined/failed installOnQuit clears armed flag before fallback quit and preserves stopBackgroundOnQuit.
  isBackground = true
  mainProcessState.stopBackgroundOnQuit = true
  appMock.quit()
  expect(quitEvents[1]).toEqual({ prevented: true, armedFlagOnEntry: false })
  await vi.waitFor(() => expect(quitEvents).toHaveLength(3))
  expect(restartCalls).toBe(1)
  expect(quitEvents[2]).toEqual({ prevented: false, armedFlagOnEntry: false })
  expect(lifecycle.intent).toBe('user-quit-completely')

  // (c) Internal idle retirement with no window never enters installOnQuit.
  lifecycle.release()
  mainProcessState.isQuitting = false
  mainProcessState.desktopActivationGate = {
    getState: () => 'ready',
    requestActivation: () => {},
    markReady: () => {},
    markBlocked: () => {}
  }
  await activeSession.command('install-on-quit', '0.3.16')
  expect(activeSession.hasArmedInstallOnQuit()).toBe(true)
  windowsOpen = false
  canRetire = true
  restartMode = 'commit'
  expect(idleCheck).toBeDefined()
  idleCheck?.()
  await vi.waitFor(() => expect(quitEvents).toHaveLength(4))
  expect(quitEvents[3]).toEqual({ prevented: false, armedFlagOnEntry: false })
  expect(restartCalls).toBe(1)
  expect(activeSession.hasArmedInstallOnQuit()).toBe(true)
})

it('parks serve supervisors after consent review and enforces remaining park budget before staging (P1.7)', async () => {
  vi.resetModules()
  const callOrder: string[] = []

  vi.doMock('electron', () => ({
    app: {
      getPath: () => tempRoot,
      getVersion: () => '0.3.15',
      once: () => {},
      quit: () => {}
    },
    BaseWindow: { getAllWindows: () => [] }
  }))
  vi.doMock('../../startup/quit/installed-bundle-replacement', () => ({
    isInstalledBundleReplaced: async () => false
  }))
  vi.doMock('../../updater/mac-install/macos-shipit-scheduling', () => ({
    configureMacShipItScheduling: () => {}
  }))
  vi.doMock('../../updater/lifecycle/updater-installer-session-release', () => ({
    freezeWindowListForInstaller: () => {},
    releaseSessionsForInstaller: () => 0,
    resumeWindowListAfterInstallerAbort: () => {}
  }))
  vi.doMock('../../updater/updater-lifecycle-diagnostics', () => ({
    recordUpdaterLifecycle: () => {}
  }))
  vi.doMock('../../startup/shell-environment/hydrate-shell-path', () => ({
    runWithLaunchPath: <T>(fn: () => T) => fn()
  }))
  vi.doMock('../../updater/lifecycle/update-trace', () => ({
    traceLifecycle: () => {}
  }))
  vi.doMock('../../updater/mac-install/shipit-leftover-recovery', () => ({
    prepareLoupistShipItStaging: async () => {
      callOrder.push('shipit')
      return { outcome: 'clean', releaseOwner: async () => {} }
    }
  }))
  vi.doMock('../../updater/lifecycle/update-consent', () => ({
    registerSessionImpacts: () => () => {},
    captureUpdateConsent: () => ({
      review: async () => {
        callOrder.push('review')
        return true
      },
      validate: () => {},
      recheck: async () => {},
      checkpoint: async () => {},
      rollback: () => {}
    })
  }))

  vi.doMock('../../updater/lifecycle/mac-install-preflight-park', () => ({
    verifyMacInstallHost: async () => {},
    parkOrRefuseMacInstallBlockers: async () => {
      callOrder.push('park')
      return false
    },
    verifyMacFastPreflight: async () => {},
    resolveMacStageTimeoutMs: () => 1_000
  }))

  const { SourceInstallExecution } =
    await import('../../updater/lifecycle/source-install-execution')

  class TestExecutor extends SourceInstallExecution {
    committed = false
    protected override commitInFlightInstall(): void {
      this.committed = true
    }
    protected override isRequiredTeamUpdate(): boolean {
      return false
    }
    protected override recordCompletedUpdateCheck(): void {}
    protected override async sendCheckFailureStatus(): Promise<void> {}
    protected override scheduleAutomaticUpdateCheck(): void {}
    protected override checkForUpdatesFromMenu(): void {}
  }

  const executor = new TestExecutor()
  const session = executor.useReleaseSource(
    {
      channel: 'mac',
      current: '0.3.15',
      canInstall: true,
      publish: () => {},
      trace: () => {},
      source: {
        check: async () => ({
          release: {
            version: '0.3.16',
            mac: { sha256: sha('a'), size: 100, manifestSha256: sha('b') }
          }
        }),
        open: async () => {},
        download: async (version) => ({
          version,
          digest: sha('a'),
          stage: async () => {
            callOrder.push('stage')
          },
          quitAndInstall: () => {
            callOrder.push('quit')
          }
        })
      }
    },
    {
      agents: () => [],
      settled: async () => {},
      sealWrites: async () => () => {},
      preserveState: async () => {},
      verifyHost: async () => {},
      handoff: () => async () => {}
    }
  )

  await session.command('check')
  await session.command('download', '0.3.16')
  await session.command('restart', '0.3.16')
  expect(callOrder).toEqual(['review', 'park', 'shipit', 'stage', 'quit'])
  expect(executor.committed).toBe(true)

  // Real park deadline budget check with synthetic fixed clock and disposable .app directory.
  vi.doUnmock('../../updater/lifecycle/mac-install-preflight-park')
  vi.resetModules()
  const { parkServeSupervisorsForInstall, releaseServeSupervisorPark } =
    await import('../../updater/lifecycle/serve-supervisor-install-park')
  const { resolveMacStageTimeoutMs } =
    await import('../../updater/lifecycle/mac-install-preflight-park')
  const bundleDir = join(tempRoot, 'Loupist.app')
  const exePath = join(bundleDir, 'Contents', 'MacOS', 'Loupist')
  const infoPlist = join(bundleDir, 'Contents', 'Info.plist')
  const coordDir = join(tempRoot, 'coord')
  await mkdir(join(bundleDir, 'Contents', 'MacOS'), { recursive: true })
  await mkdir(coordDir, { recursive: true })
  await writeFile(exePath, 'binary')
  await writeFile(infoPlist, '<plist/>')
  const T0 = 1_700_000_000_000
  try {
    const parked = await parkServeSupervisorsForInstall(exePath, [], {
      macUserDataRoot: coordDir,
      listBlockers: async () => [],
      now: () => T0
    })
    expect(parked).toEqual({ kind: 'parked' })
    expect(resolveMacStageTimeoutMs(true, false, () => T0 + 1_000)).toBe(79_000)
    // No 10s floor cutting into the 40s post-stage reserve: 46s remaining yields 6s.
    expect(resolveMacStageTimeoutMs(true, false, () => T0 + 74_000)).toBe(6_000)
    expect(() => resolveMacStageTimeoutMs(true, false, () => T0 + 80_000)).toThrow(
      'Loupist restart failed (instance)'
    )
    const { consentStaging } = await import('../../updater/mac-install/consent-staging')
    const order: string[] = []
    const native = Object.assign(new EventEmitter(), {
      getFeedURL: () => 'http://127.0.0.1:8282',
      checkForUpdates: () => {
        order.push('check')
        native.emit('update-downloaded')
      }
    })
    const staged = consentStaging(
      native,
      async () => {
        order.push('verify')
      },
      () => {}
    )
    await staged.stage(
      async () => {
        order.push('beforeSubmit')
      },
      () => {
        order.push('onSubmit')
      },
      {
        resolveTimeoutMs: () => {
          order.push('resolveTimeoutMs')
          return 1_000
        }
      }
    )
    expect(order).toEqual(['verify', 'beforeSubmit', 'resolveTimeoutMs', 'onSubmit', 'check'])
  } finally {
    await releaseServeSupervisorPark()
  }
})
