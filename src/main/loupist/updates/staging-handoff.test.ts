import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  attachOwnerToUnsettledAttempt,
  consentStaging,
  hasUnsettledNativeAttempt,
  onUnsettledNativeAttemptSettled
} from '../../updater/mac-install/consent-staging'
import { openVerifiedMacZipSnapshot, streamZipSnapshot } from './mac-zip-snapshot'
import { ReleaseSession } from '../../updater/lifecycle/release-session'
import {
  loadVerifiedCachedDownload,
  pruneSupersededCachedZips,
  saveCachedDownloadReceipt
} from './cached-download'
import { reconcileUpdate, updateHandoff } from './handoff'
import { startLocalSquirrelFeed } from './mac-squirrel-feed'
import { updatePreferences } from './preferences'
import type { MacAssets, ReleaseSnapshot } from './release'

let home: string
const sha = (char: string) => char.repeat(64)

function makeAssets(bytes: Buffer): { assets: MacAssets; sha512: string } {
  return {
    assets: {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
      manifestSha256: sha('f')
    },
    sha512: createHash('sha512').update(bytes).digest('base64')
  }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'loupist-staging-handoff-'))
})

afterEach(async () => {
  vi.useRealTimers()
  await rm(home, { recursive: true, force: true })
})

it('blocks version/digest mismatches, stale hydration, same-version digest swaps, and concurrent state clobbers (P1.3)', async () => {
  const offer317B: ReleaseSnapshot = {
    release: {
      version: '0.3.17',
      mac: { sha256: sha('b'), size: 120, manifestSha256: sha('d') }
    }
  }
  const downloadDeferred = Promise.withResolvers<void>()
  const saveDeferred = Promise.withResolvers<void>()
  const checkDeferred = Promise.withResolvers<ReleaseSnapshot>()
  let checkCount = 0
  let disposed = 0
  let restartedWith: string | undefined

  const prefs = await updatePreferences(home)
  const slowPrefs = {
    ...prefs,
    save: async (patch: Parameters<typeof prefs.save>[0]) => {
      if (patch.mode) {
        await saveDeferred.promise
      }
      return prefs.save(patch)
    }
  }
  const session = new ReleaseSession({
    channel: 'mac',
    current: '0.3.15',
    canInstall: true,
    preferences: slowPrefs,
    publish: () => {},
    trace: () => {},
    source: {
      check: async () => (checkCount++ === 0 ? offer317B : checkDeferred.promise),
      open: async () => {},
      download: async (version, assets) => {
        await downloadDeferred.promise
        return {
          version,
          digest: assets.sha256,
          stage: async () => {},
          quitAndInstall: () => {},
          dispose: () => {
            disposed++
          }
        }
      }
    },
    restart: async (artifact, _review, expected) => {
      restartedWith = `${artifact.version}:${artifact.digest}:${expected?.digest}`
      await Promise.withResolvers<void>().promise
    }
  })

  await session.command('check')
  // Delayed 0.3.16 hydration must not replace 0.3.17 available.
  expect(
    session.hydrateCachedDownload(
      { version: '0.3.16', mac: { sha256: sha('a'), size: 100, manifestSha256: sha('c') } },
      {
        version: '0.3.16',
        digest: sha('a'),
        stage: async () => {},
        quitAndInstall: () => {},
        dispose: () => {
          disposed++
        }
      },
      0
    )
  ).toBe(false)
  expect(session.snapshot()).toMatchObject({ status: 'available', version: '0.3.17' })

  // Start download AND a slow set-mode save; download finishes before save resolves.
  const dl = session.command('download', '0.3.17')
  const modeSave = session.command('set-mode', 'manual')
  downloadDeferred.resolve()
  await dl
  expect(session.snapshot().status).toBe('ready')
  saveDeferred.resolve()
  await modeSave
  expect(session.snapshot()).toMatchObject({ status: 'ready', mode: 'manual' })

  // Arm 0.3.17 with digest B; delayed same-version digest C receipt must be rejected without stealing arm.
  await session.command('install-on-quit', '0.3.17')
  expect(session.hasArmedInstallOnQuit()).toBe(true)
  expect(
    session.hydrateCachedDownload(
      { version: '0.3.17', mac: { sha256: sha('c'), size: 120, manifestSha256: sha('d') } },
      {
        version: '0.3.17',
        digest: sha('c'),
        stage: async () => {},
        quitAndInstall: () => {},
        dispose: () => {
          disposed++
        }
      }
    )
  ).toBe(false)
  expect(session.hasArmedInstallOnQuit()).toBe(true)
  expect(disposed).toBe(2)

  // Starting restart invalidates an in-flight manual check so its failure cannot overwrite restarting.
  const inflightCheck = session.command('check')
  void session.command('restart', '0.3.17')
  checkDeferred.reject(new Error('offline'))
  await inflightCheck
  expect(session.snapshot()).toMatchObject({ status: 'restarting', failure: undefined })
  expect(restartedWith).toBe(`0.3.17:${sha('b')}:${sha('b')}`)
})

it('serves pinned unlinked bytes even if ZIP is replaced after hashing, rejects bad URLs, and cleans up on setFeedURL throw (P1.4/P1.7)', async () => {
  const zipPath = join(home, 'Loupist-0.3.17-macOS-arm64.zip')
  const payload = Buffer.from('verified-original-bytes-payload')
  await writeFile(zipPath, payload)
  const { assets, sha512 } = makeAssets(payload)

  let feedHandle: Awaited<ReturnType<typeof startLocalSquirrelFeed>> | undefined
  let feedUrl = ''
  let feedHeaders: Record<string, string> | undefined
  let checks = 0
  let installs = 0
  const native = Object.assign(new EventEmitter(), {
    setFeedURL: (options: { url: string; headers?: Record<string, string> }) => {
      feedUrl = options.url
      feedHeaders = options.headers
    },
    getFeedURL: () => feedUrl,
    checkForUpdates: () => {
      checks++
      void (async () => {
        const fixedDate = new Date('2026-01-01T00:00:00.000Z')
        // Replace the file on disk AFTER feed setup/hashing; pinned unlinked FD must still serve original bytes.
        await writeFile(zipPath, Buffer.from('tampered-after-hash-replacement!'))
        const feedRes = await fetch(`${feedUrl}/`, { headers: feedHeaders })
        const feedJson: { url: string } = await feedRes.json()
        // Prefix mismatch & missing URL must both be ignored.
        native.emit('update-downloaded', {}, '', '', fixedDate, `${feedJson.url}?extra=1`)
        native.emit('update-downloaded', {}, '', '', fixedDate, undefined)
        const prefixRes = await fetch(`${feedJson.url}.extra`)
        expect(prefixRes.status).toBe(404)
        const assetRes = await fetch(feedJson.url)
        const served = Buffer.from(await assetRes.arrayBuffer())
        expect(served.equals(payload)).toBe(true)
        await vi.waitFor(() => expect(feedHandle?.isServed()).toBe(true))
        native.emit('update-downloaded', {}, '', '', fixedDate, feedJson.url)
      })()
    },
    quitAndInstall: () => {
      installs++
    }
  })

  const update = consentStaging(
    native,
    async () => {},
    () => native.quitAndInstall(),
    {
      version: '0.3.17',
      prepareFeed: async () => {
        feedHandle = await startLocalSquirrelFeed(native, zipPath, assets, sha512)
        return feedHandle
      }
    }
  )
  await update.stage()
  expect(checks).toBe(1)
  expect(installs).toBe(0)
  const activeFeed = feedUrl
  update.quitAndInstall()
  expect(installs).toBe(1)
  await expect(fetch(`${activeFeed}/`)).rejects.toThrow()

  // Synchronous setFeedURL throw must close the HTTP server cleanly.
  await writeFile(zipPath, payload)
  const throwingNative = {
    setFeedURL: (options: { url: string }) => {
      feedUrl = options.url
      throw new Error('setFeedURL boom')
    }
  }
  await expect(startLocalSquirrelFeed(throwingNative, zipPath, assets, sha512)).rejects.toThrow(
    'setFeedURL boom'
  )
  await expect(fetch(`${feedUrl}/`)).rejects.toThrow()
})

it('protects against late native errors after timeout, binds owner until settlement, and allows retry after conclusive failure (P1.7/P1.8)', async () => {
  vi.useFakeTimers()
  const native = Object.assign(new EventEmitter(), {
    getFeedURL: () => 'http://127.0.0.1:8282',
    checkForUpdates: () => {}
  })
  const update = consentStaging(
    native,
    async () => {},
    () => {},
    { version: '0.3.17' }
  )

  // Conclusive pre-submit failure must leave object retryable.
  await expect(
    update.stage(async () => {
      throw new Error('handoff-failed')
    })
  ).rejects.toThrow('handoff-failed')

  // Conclusive native error resets cleanly for another retry.
  let calls = 0
  native.checkForUpdates = () => {
    calls++
    if (calls === 1) {
      native.emit('error', new Error('transient-native'))
    } else if (calls === 3) {
      native.emit('update-downloaded')
    }
  }
  await expect(update.stage()).rejects.toThrow('transient-native')
  expect(calls).toBe(1)

  // Timeout marks attempt indeterminate, blocks resubmission, retains owner, and survives late native error.
  const stagePromise = update.stage(undefined, undefined, { timeoutMs: 500 })
  const timeoutExpectation = expect(stagePromise).rejects.toMatchObject({ code: 'uncertain' })
  await vi.advanceTimersByTimeAsync(500)
  await timeoutExpectation
  expect(hasUnsettledNativeAttempt(native)).toBe(true)
  expect(native.listenerCount('error')).toBeGreaterThan(0)
  let released = false
  expect(
    attachOwnerToUnsettledAttempt(native, async () => {
      released = true
    })
  ).toBe(true)
  await expect(update.stage()).rejects.toMatchObject({ code: 'uncertain' })
  expect(() => native.emit('error', new Error('late-native-boom'))).not.toThrow()
  await Promise.resolve()
  expect(released).toBe(true)
  expect(hasUnsettledNativeAttempt(native)).toBe(false)
})

it('refuses to delete outside cache on symlinked pending parent, prunes only confined superseded ZIPs, and reconciles uncertain handoff (P1.4/P1.6/P2.3)', async () => {
  const externalDir = join(home, 'external')
  const cacheDir = join(home, 'cache')
  await mkdir(externalDir, { recursive: true })
  await mkdir(cacheDir, { recursive: true })
  const externalZip = join(externalDir, 'Loupist-0.3.17-macOS-arm64.zip')
  const bytes = Buffer.from('precious-external-file')
  await writeFile(externalZip, bytes)
  const { assets, sha512 } = makeAssets(bytes)
  await symlink(externalDir, join(cacheDir, 'pending'))

  await saveCachedDownloadReceipt(home, {
    version: '0.3.17',
    sha256: assets.sha256,
    sha512,
    size: assets.size,
    manifestSha256: assets.manifestSha256
  })
  expect(await loadVerifiedCachedDownload(home, cacheDir, '0.3.15')).toBeNull()
  // External file behind symlinked parent MUST survive untouched.
  expect(existsSync(externalZip)).toBe(true)
  await pruneSupersededCachedZips(cacheDir, 'Loupist-0.3.18-macOS-arm64.zip')
  expect(existsSync(externalZip)).toBe(true)

  // Private confined cache skips raw pathname unlink during prune and failed-verification recovery.
  const realCache = join(home, 'real-cache')
  const realPending = join(realCache, 'pending')
  await mkdir(realPending, { recursive: true, mode: 0o700 })
  await chmod(realCache, 0o700)
  await chmod(realPending, 0o700)
  await chmod(join(home, '.loupist-upgrades'), 0o700)
  const oldZip = join(realPending, 'Loupist-0.3.16-macOS-arm64.zip')
  const keepZip = join(realPending, 'Loupist-0.3.17-macOS-arm64.zip')
  await writeFile(oldZip, 'old')
  await writeFile(keepZip, bytes)
  await pruneSupersededCachedZips(realCache, 'Loupist-0.3.17-macOS-arm64.zip')
  expect(existsSync(oldZip)).toBe(true)
  expect(existsSync(keepZip)).toBe(true)

  // Failed verification clears receipt only and leaves zipPath intact (no pathname unlink race).
  await writeFile(keepZip, Buffer.from('corrupt-bytes-here'))
  expect(await loadVerifiedCachedDownload(home, realCache, '0.3.15')).toBeNull()
  expect(existsSync(keepZip)).toBe(true)
  expect(existsSync(join(home, '.loupist-upgrades', 'cached-download.json'))).toBe(false)

  // Follow-up reconciliation transitions uncertain -> installed cleanly via ReleaseSession.
  const handoff = updateHandoff(home, '0.3.15', '0.3.17', sha('e'))
  await handoff('uncertain')
  let active = true
  const session = new ReleaseSession({
    channel: 'mac',
    current: '0.3.15',
    initialStatus: 'uncertain',
    canInstall: true,
    publish: () => {},
    trace: () => {},
    source: null,
    reconcile: () =>
      reconcileUpdate(home, active ? '0.3.15' : '0.3.17', {
        isInstallerActive: async () => active,
        hasPendingRequest: async () => active
      })
  })
  expect((await session.reconcileIfUncertain()).status).toBe('uncertain')
  active = false
  expect((await session.reconcileIfUncertain()).status).toBe('idle')
})

it('seals admitWork while draining or when lifecycle is sealed', async () => {
  vi.resetModules()
  const { lifecycle: freshLifecycle } = await import('../../core-desktop/lifecycle-coordinator')
  const { admitWork: freshAdmitWork, sealWrites: freshSealWrites } =
    await import('../write-barrier')
  const resume = await freshSealWrites()
  await expect(freshAdmitWork(async () => 'blocked')).rejects.toThrow('preparing to restart')
  resume()
  expect(await freshAdmitWork(async () => 'ok')).toBe('ok')
  freshLifecycle.reserve('manual-update')
  freshLifecycle.commit()
  await expect(freshAdmitWork(async () => 'blocked')).rejects.toThrow('preparing to restart')
  vi.resetModules()
})

it('unlinks snapshot before copying on POSIX and fails streamZipSnapshot on premature close (Blocker 3)', async () => {
  const zipPath = join(home, 'Loupist-0.3.17-macOS-arm64.zip')
  const payload = Buffer.from('snapshot-unlink-before-copy-payload')
  await writeFile(zipPath, payload)
  const { assets, sha512 } = makeAssets(payload)
  const beforeSnaps = (await readdir(tmpdir())).filter((n) => n.startsWith('loupist-zip-snap-'))
  const snap = await openVerifiedMacZipSnapshot(zipPath, assets, sha512)
  try {
    if (process.platform !== 'win32') {
      const duringSnaps = (await readdir(tmpdir())).filter((n) => n.startsWith('loupist-zip-snap-'))
      expect(duringSnaps).toEqual(beforeSnaps)
    }
    const fakeResponse = Object.assign(new EventEmitter(), {
      destroyed: false,
      writeHead: () => {},
      write: (): boolean => {
        queueMicrotask(() => fakeResponse.emit('close'))
        return false
      },
      end: () => {},
      destroy() {
        this.destroyed = true
      }
    })
    let completion: { servedBytes: number; failed: boolean } | undefined
    await streamZipSnapshot(snap, fakeResponse, (servedBytes, failed) => {
      completion = { servedBytes, failed }
    })
    expect(completion?.failed).toBe(true)
    expect(fakeResponse.listenerCount('drain')).toBe(0)
    expect(fakeResponse.listenerCount('close')).toBe(0)
    expect(fakeResponse.listenerCount('error')).toBe(0)

    // Recheck premature close immediately after awaited fd.read before writing.
    let writeCalls = 0
    const closingResponse = Object.assign(new EventEmitter(), {
      destroyed: false,
      writeHead: () => {},
      write: () => {
        writeCalls++
        return true
      },
      end: () => {},
      destroy() {
        this.destroyed = true
      }
    })
    const realRead = snap.fd.read.bind(snap.fd)
    const wrappedSnap = {
      ...snap,
      fd: Object.assign(Object.create(snap.fd), {
        read: async (...args: Parameters<typeof realRead>) => {
          const result = await realRead(...args)
          closingResponse.emit('close')
          return result
        }
      })
    }
    let postReadCompletion: { servedBytes: number; failed: boolean } | undefined
    await streamZipSnapshot(wrappedSnap, closingResponse, (servedBytes, failed) => {
      postReadCompletion = { servedBytes, failed }
    })
    expect(writeCalls).toBe(0)
    expect(postReadCompletion).toEqual({ servedBytes: 0, failed: true })
    expect(closingResponse.listenerCount('close')).toBe(0)
    expect(closingResponse.listenerCount('error')).toBe(0)
  } finally {
    await snap.close()
  }
})

it('correlates late unsettled settlement to exact asset URL and discards stale reconciles (Blocker 5)', async () => {
  vi.useFakeTimers()
  const native = Object.assign(new EventEmitter(), {
    getFeedURL: () => 'http://127.0.0.1:8282',
    checkForUpdates: () => {}
  })
  const expectedAssetUrl = 'http://127.0.0.1:8282/expected.zip'
  const update = consentStaging(
    native,
    async () => {},
    () => {},
    {
      version: '0.3.17',
      prepareFeed: async () => ({
        feedUrl: 'http://127.0.0.1:8282',
        assetUrl: expectedAssetUrl,
        isServed: () => true,
        close: () => {}
      })
    }
  )
  const stagePromise = update.stage(undefined, undefined, { timeoutMs: 200 })
  const timeoutExpectation = expect(stagePromise).rejects.toMatchObject({ code: 'uncertain' })
  await vi.advanceTimersByTimeAsync(200)
  await timeoutExpectation

  let ownerReleased = 0
  let settledCount = 0
  const settledDone = Promise.withResolvers<void>()
  attachOwnerToUnsettledAttempt(native, async () => {
    ownerReleased++
  })
  onUnsettledNativeAttemptSettled(native, () => {
    settledCount++
    settledDone.resolve()
  })

  // Mismatched asset URL MUST NOT release owner or settle the attempt.
  native.emit('update-downloaded', {}, '', '', new Date(0), 'http://127.0.0.1:8282/other.zip')
  await Promise.resolve()
  expect(hasUnsettledNativeAttempt(native)).toBe(true)
  expect(ownerReleased).toBe(0)
  expect(settledCount).toBe(0)

  // Matching asset URL settles once and releases owner.
  native.emit('update-downloaded', {}, '', '', new Date(0), expectedAssetUrl)
  await settledDone.promise
  expect(settledCount).toBe(1)
  expect(ownerReleased).toBe(1)
  expect(hasUnsettledNativeAttempt(native)).toBe(false)

  // Overlapping recovery and manual check share one reconcile promise per sessionRevision (P1.4).
  vi.useRealTimers()
  const handoff = updateHandoff(home, '0.3.15', '0.3.17', sha('e'))
  await handoff('uncertain')
  const gate = Promise.withResolvers<void>()
  let reconcileCalls = 0
  let checkCalls = 0
  const session = new ReleaseSession({
    channel: 'mac',
    current: '0.3.15',
    initialStatus: 'uncertain',
    canInstall: true,
    publish: () => {},
    trace: () => {},
    source: {
      check: async () => {
        checkCalls++
        return { release: null }
      },
      open: async () => {}
    },
    reconcile: async () => {
      reconcileCalls++
      await gate.promise
      return reconcileUpdate(home, '0.3.15', {
        isInstallerActive: async () => false,
        hasPendingRequest: async () => false
      })
    }
  })
  const p1 = session.reconcileIfUncertain()
  const p2 = session.command('check')
  expect(p1).not.toBe(p2)
  gate.resolve()
  const [r1, r2] = await Promise.all([p1, p2])
  expect(reconcileCalls).toBe(1)
  expect(checkCalls).toBe(1)
  expect(existsSync(join(home, '.loupist-upgrades', 'handoff.json'))).toBe(false)
  expect(r1).toMatchObject({ status: 'idle', failure: 'interrupted' })
  expect(r2.status).toBe('current')
  expect(session.snapshot().status).toBe('current')

  // Revision bump during an in-flight reconciliation still discards the stale result.
  const { coalesceUncertainReconcile } =
    await import('../../updater/lifecycle/release-check-schedule')
  const staleGate = Promise.withResolvers<'interrupted'>()
  let rev = 1
  let latest = session.snapshot()
  latest = { ...latest, status: 'uncertain' }
  let active: { revision: number; promise: Promise<typeof latest> } | null = null
  const staleRun = coalesceUncertainReconcile({
    getLatest: () => latest,
    reconcile: () => staleGate.promise,
    getRevision: () => rev,
    getActive: () => active,
    setActive: (next) => (active = next),
    setStatus: (status, _dismissed, failure) => (latest = { ...latest, status, failure })
  })
  rev = 2
  staleGate.resolve('interrupted')
  expect((await staleRun).status).toBe('uncertain')
})

it('blocks createMacReconciler from consuming handoff.json while native attempt is unsettled (Blocker 5)', async () => {
  vi.useFakeTimers()
  vi.resetModules()
  const mockAutoUpdater = Object.assign(new EventEmitter(), {
    getFeedURL: () => 'http://127.0.0.1:8282',
    checkForUpdates: () => {}
  })
  const sweepCalls = { count: 0 }
  vi.doMock('electron', () => ({
    app: { getVersion: () => '0.3.15', getPath: () => home, once: () => {} },
    autoUpdater: mockAutoUpdater,
    clipboard: { writeText: () => {} },
    powerMonitor: { on: () => {}, off: () => {} },
    shell: { openExternal: async () => {} }
  }))
  vi.doMock('../../updater/mac-install/shipit-leftover-recovery', () => ({
    prepareLoupistShipItStaging: () => {
      sweepCalls.count++
      return null
    },
    releaseThisProcessShipItOwners: async () => {},
    shipItRequestPath: () => join(home, 'nonexistent-ShipItState.plist')
  }))
  try {
    const handoffMod = await import('./handoff')
    await handoffMod.updateHandoff(home, '0.3.15', '0.3.17', sha('e'))('uncertain')
    const stagingMod = await import('../../updater/mac-install/consent-staging')
    const fallbackMod = await import('./desktop-fallback')
    const update = stagingMod.consentStaging(
      mockAutoUpdater,
      async () => {},
      () => {},
      {
        version: '0.3.17'
      }
    )
    const stagePromise = update.stage(undefined, undefined, { timeoutMs: 200 })
    const timeoutExpectation = expect(stagePromise).rejects.toMatchObject({ code: 'uncertain' })
    await vi.advanceTimersByTimeAsync(200)
    await timeoutExpectation

    const reconciler = fallbackMod.createMacReconciler(home, '0.3.15', true)
    expect(await reconciler()).toBe('uncertain')
    expect(existsSync(join(home, '.loupist-upgrades', 'handoff.json'))).toBe(true)
    expect(sweepCalls.count).toBe(0)

    mockAutoUpdater.emit('error', new Error('settled-late'))
    await Promise.resolve()
    expect(stagingMod.hasUnsettledNativeAttempt(mockAutoUpdater)).toBe(false)
  } finally {
    vi.doUnmock('electron')
    vi.doUnmock('../../updater/mac-install/shipit-leftover-recovery')
    vi.resetModules()
  }
})
