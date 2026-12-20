import { chmod, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mainProcessState } from '../../startup/main-process-state'
import { quitTeardownStartGate } from '../../startup/quit/quit-teardown-start-gate'
import { resumeWindowListAfterInstallerAbort } from '../../updater/lifecycle/updater-installer-session-release'
import {
  isNativeUpdateInstallUnderWay,
  isQuittingForUpdate,
  setLoupistInstallInProgress
} from '../../updater/updater-service-slot'
import { quitAttemptCoordinator } from '../../window/quit-attempt-coordinator'
import { admitWork, draining } from './drain'
import { quitForMacInstall } from './mac-quit'
import { macRestart } from './mac-restart'
import { restartForMacUpdate } from './restart'
import { LoupistUpdates } from './service'

const { app, native } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events')
  const app = Object.assign(new EventEmitter(), {
    getPath: (key: string) => (key === 'exe' ? join(bundle, 'Contents', 'MacOS', 'Loupist') : home),
    getVersion: () => '0.3.3'
  })
  const native = Object.assign(new EventEmitter(), {
    getFeedURL: () => 'http://127.0.0.1:8282',
    checkForUpdates: () => {
      submissions++
      if (failStaging) {
        native.emit('error', new Error('staging failed'))
      } else {
        native.emit('update-downloaded')
      }
    }
  })
  return { app, native }
})

let home: string
let bundle: string
let held: boolean
let frozen: boolean
let closed: boolean
let submissions: number
let failStaging: boolean
const window = {
  webContents: { mainFrame: {}, isDestroyed: () => closed, isCrashed: () => false },
  isDestroyed: () => closed,
  close: () => {
    closed = true
    app.emit('window-all-closed')
  }
}

vi.mock('electron', () => ({
  app,
  autoUpdater: native,
  BaseWindow: { getAllWindows: () => (closed ? [] : [window]) }
}))
vi.mock('./release', () => ({
  checkLatestRelease: async () => ({ release: { version: '0.3.4', mac: {} } })
}))
vi.mock('../../startup/main-process-state', () => ({
  mainProcessState: { isQuitting: false, core: {} }
}))
vi.mock('../../startup/quit/main-process-quit', () => ({
  abortMainProcessQuit: () => {
    mainProcessState.isQuitting = false
    frozen = false
  }
}))
vi.mock('../../startup/quit/installed-bundle-restart', () => ({
  isQuittingOrUpdating: () => mainProcessState.isQuitting || isQuittingForUpdate()
}))
vi.mock('../../updater/lifecycle/automatic-install-blocking-work', () => ({
  hasAutomaticInstallBlockingWork: () => false
}))
vi.mock('../../ipc/pty/provider/kill-all', () => ({}))
vi.mock('../../window/window-list/app-window-list-coordinator', () => ({
  appWindowList: {
    freezeAndFlushForQuit: () => {
      frozen = true
    },
    resumeAfterQuitAborted: () => {
      frozen = false
    }
  }
}))
vi.mock('../../window/app-window-registry', () => ({
  mainWindow: () => (closed ? null : window),
  fullAppWindows: () => (closed ? [] : [window])
}))
vi.mock('../../window/renderer-relays/native-unload-coordinator', () => ({
  getWindowCloseInFlight: () => undefined,
  prepareRendererForUpdate: async () => {
    held = true
    return () => {
      held = false
    }
  }
}))

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'loupist-restart-')))
  bundle = join(home, 'Applications', 'Loupist.app')
  await mkdir(bundle, { recursive: true })
  held = frozen = closed = false
  submissions = 0
  failStaging = false
  // MacUpdater already consumes native errors for logging.
  native.on('error', () => {})
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  quitTeardownStartGate.resetForTests()
  setLoupistInstallInProgress(false)
  resumeWindowListAfterInstallerAbort()
  native.removeAllListeners()
  app.removeAllListeners()
  quitAttemptCoordinator.resetForTests()
  await rm(home, { recursive: true, force: true })
})

async function ready(install: () => void, verify: () => Promise<void> = async () => {}) {
  const published: string[] = []
  const service = new LoupistUpdates({
    current: '0.3.3',
    channel: 'mac',
    publish: (state) => published.push(state.status),
    open: async () => {},
    install: {
      download: async (version) => ({ version, ...macRestart(native, verify, install) }),
      restart: (update) =>
        restartForMacUpdate(update, {
          hasWorkingAgents: () => false,
          preserveState: async () => {
            expect(draining()).toBe(true)
          }
        })
    }
  })
  await service.command('check')
  expect((await service.command('download', '0.3.4')).status).toBe('ready')
  return { service, published, restart: () => service.command('restart', '0.3.4') }
}

const faults = [
  'staging error',
  'throw',
  'in-quit error',
  'next-turn error',
  'close veto',
  'stalled close',
  'before-quit veto',
  'stalled quit'
]

it.skipIf(process.platform === 'win32').each(faults)(
  'recovers without resubmitting after %s',
  async (fault) => {
    const error = new Error('relaunch failed')
    failStaging = fault === 'staging error'
    let quitCount = 0
    if (fault === 'stalled quit' || fault === 'stalled close') {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    }
    if (fault === 'close veto' || fault === 'stalled close') {
      vi.spyOn(window, 'close').mockImplementationOnce(() => {
        if (fault === 'close veto') {
          quitAttemptCoordinator.abortAttempt()
        } else {
          vi.runAllTimers()
        }
      })
    }
    const { service, restart, published } = await ready(() => {
      quitCount++
      if (fault === 'throw') {
        throw error
      }
      if (fault === 'in-quit error') {
        native.emit('error', error)
      }
      if (fault === 'next-turn error') {
        setImmediate(() => native.emit('error', error))
      }
      if (fault === 'before-quit veto') {
        mainProcessState.isQuitting = true
        quitAttemptCoordinator.clearActiveAttempt()
        const event = { defaultPrevented: false }
        app.emit('before-quit', event)
        event.defaultPrevented = true
      }
      if (fault === 'stalled quit') {
        vi.runAllTimers()
      }
    })
    expect((await restart()).status).toBe('uncertain')
    const reachedInstall = !failStaging && fault !== 'close veto' && fault !== 'stalled close'
    expect(quitCount).toBe(reachedInstall ? 1 : 0)
    expect(closed).toBe(reachedInstall)
    expect(mainProcessState.isQuitting).toBe(false)
    expect(isQuittingForUpdate()).toBe(false)
    expect(isNativeUpdateInstallUnderWay()).toBe(false)
    expect(quitAttemptCoordinator.hasActiveAttempt()).toBe(false)
    expect({ held, frozen, draining: draining() }).toEqual({
      held: false,
      frozen: false,
      draining: false
    })
    expect(await admitWork(async () => 'accepted')).toBe('accepted')
    expect(native.listenerCount('error')).toBe(1)
    expect(app.eventNames()).toEqual([])
    const handoff = JSON.parse(
      await readFile(join(home, '.loupist-upgrades', 'handoff.json'), 'utf8')
    )
    expect(handoff).toMatchObject({ stage: 'uncertain', expected: '0.3.4' })
    native.emit('error', error)
    expect((await service.command('check')).status).toBe('uncertain')
    expect((await restart()).status).toBe('uncertain')
    expect(published.filter((status) => status === 'uncertain')).toHaveLength(1)
    expect(submissions).toBe(1)
  }
)

it('refuses to submit if a new window opens during window-all-closed', async () => {
  app.once('window-all-closed', () => {
    closed = false
  })
  let submitted = false
  const pending = quitForMacInstall(() => {
    submitted = true
    native.emit('error', new Error('already submitted'))
  })
  await expect(pending).rejects.toThrow('cannot safely restart')
  expect(submitted).toBe(false)
  expect(isQuittingForUpdate()).toBe(false)
  expect(quitAttemptCoordinator.hasActiveAttempt()).toBe(false)
})

it.each([false, true])(
  'leaves committed teardown in control (racing native error: %s)',
  async (race) => {
    vi.useFakeTimers()
    await quitForMacInstall(() => {
      const event = { preventDefault() {} }
      quitAttemptCoordinator.clearActiveAttempt()
      quitTeardownStartGate.tryStart(event)
      if (race) {
        native.emit('error', new Error('late relaunch failure'))
      }
      app.emit('will-quit', event)
    })
    expect(vi.getTimerCount()).toBe(0)
    expect(app.eventNames()).toEqual([])
    expect(native.listenerCount('error')).toBe(1)
    expect(isNativeUpdateInstallUnderWay() && frozen).toBe(true)
  }
)

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each(['bundle', 'parent'])(
  'blocks submission if the %s becomes read-only during final verification',
  async (target) => {
    const path = target === 'bundle' ? bundle : dirname(bundle)
    let writable = false
    const { restart } = await ready(
      () => {},
      async () => {
        if (!writable) {
          await chmod(path, 0o555)
        }
      }
    )
    try {
      expect((await restart()).status).toBe('ready')
      expect(submissions).toBe(0)
      await expect(readFile(join(home, '.loupist-upgrades', 'handoff.json'))).rejects.toMatchObject(
        {
          code: 'ENOENT'
        }
      )
      expect(held || draining()).toBe(false)
    } finally {
      await chmod(path, 0o755)
    }
    writable = true
    failStaging = true
    expect((await restart()).status).toBe('uncertain')
    expect(submissions).toBe(1)
  }
)
