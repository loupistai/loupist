import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { consentStaging } from '../../updater/mac-install/consent-staging'
import { ReleaseSession } from '../../updater/lifecycle/release-session'
import { loadVerifiedCachedDownload, saveCachedDownloadReceipt } from './cached-download'
import { reconcileUpdate, updateHandoff } from './handoff'
import { startLocalSquirrelFeed } from './mac-squirrel-feed'
import { updatePreferences } from './preferences'
import type { ReleaseSnapshot } from './release'

let home: string
const sha = (char: string) => char.repeat(64)

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'loupist-staging-handoff-'))
})

afterEach(async () => {
  vi.useRealTimers()
  await rm(home, { recursive: true, force: true })
})

it('blocks restart on version/digest mismatch (0.3.15 artifact vs 0.3.16 offer) and refreshes', async () => {
  const snapshots: ReleaseSnapshot[] = [
    {
      release: {
        version: '0.3.15',
        mac: { sha256: sha('a'), size: 100, manifestSha256: sha('b') }
      }
    },
    {
      release: {
        version: '0.3.16',
        mac: { sha256: sha('c'), size: 120, manifestSha256: sha('d') }
      }
    }
  ]
  let idx = 0
  let restarted = 0
  let disposed = 0
  const session = new ReleaseSession({
    channel: 'mac',
    current: '0.3.14',
    canInstall: true,
    preferences: await updatePreferences(home),
    publish: () => {},
    trace: () => {},
    source: {
      check: async () => snapshots[Math.min(idx++, snapshots.length - 1)],
      open: async () => {},
      download: async () => ({
        version: '0.3.15',
        digest: sha('a'),
        stage: async () => {},
        quitAndInstall: () => {},
        dispose: () => {
          disposed++
        }
      })
    },
    restart: async () => {
      restarted++
    }
  })

  await session.command('check')
  await session.command('download', '0.3.15')
  expect(session.snapshot()).toMatchObject({ status: 'ready', version: '0.3.15' })

  await session.command('check')
  expect(disposed).toBe(1)
  expect(session.snapshot()).toMatchObject({ status: 'available', version: '0.3.16' })

  await session.command('restart', '0.3.15')
  expect(restarted).toBe(0)

  const mismatchSession = new ReleaseSession({
    channel: 'mac',
    current: '0.3.14',
    canInstall: true,
    preferences: await updatePreferences(home),
    publish: () => {},
    trace: () => {},
    source: {
      check: async () => snapshots[1],
      open: async () => {}
    },
    restart: async () => {
      restarted++
    }
  })
  await mismatchSession.command('check')
  const hydrated = mismatchSession.hydrateCachedDownload(
    { version: '0.3.16', mac: { sha256: sha('c'), size: 120, manifestSha256: sha('d') } },
    {
      version: '0.3.15',
      digest: sha('a'),
      stage: async () => {},
      quitAndInstall: () => {},
      dispose: () => {
        disposed++
      }
    }
  )
  expect(hydrated).toBe(false)
  expect(restarted).toBe(0)
})

it('runs a single native checkForUpdates and quitAndInstall, ignores uncorrelated events, and closes the local feed', async () => {
  const zipPath = join(home, 'Loupist-0.3.16-macOS-arm64.zip')
  const payload = Buffer.from('verified-zip-content')
  await writeFile(zipPath, payload)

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
        // Emit an uncorrelated event before the local ZIP is fetched; it must be ignored.
        native.emit('update-downloaded', {}, '', '', fixedDate, 'http://127.0.0.1:1/wrong.zip')
        const feedRes = await fetch(`${feedUrl}/`, { headers: feedHeaders })
        const feedJson: { url: string } = await feedRes.json()
        const assetRes = await fetch(feedJson.url)
        await assetRes.arrayBuffer()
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
      version: '0.3.16',
      prepareFeed: async () => {
        feedHandle = await startLocalSquirrelFeed(native, zipPath, payload.length)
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

it('preserves uncertain handoff while installer is active and resolves to installed or interrupted cleanly', async () => {
  const handoff = updateHandoff(home, '0.3.15', '0.3.16', sha('e'))
  await handoff('uncertain')

  expect(
    await reconcileUpdate(home, '0.3.15', {
      isInstallerActive: async () => true,
      hasPendingRequest: async () => false
    })
  ).toBe('uncertain')

  expect(
    await reconcileUpdate(home, '0.3.15', {
      isInstallerActive: async () => false,
      hasPendingRequest: async () => true
    })
  ).toBe('uncertain')

  expect(
    await reconcileUpdate(home, '0.3.16', {
      isInstallerActive: async () => false,
      hasPendingRequest: async () => false
    })
  ).toBe('installed')

  await updateHandoff(home, '0.3.15', '0.3.16', sha('e'))('uncertain')
  expect(
    await reconcileUpdate(home, '0.3.15', {
      isInstallerActive: async () => false,
      hasPendingRequest: async () => false
    })
  ).toBe('interrupted')
})

it('hydrates a verified cached macOS archive on startup and rejects corrupt or outdated caches', async () => {
  const cacheDir = join(home, 'mac-cache')
  const pendingDir = join(cacheDir, 'pending')
  await mkdir(pendingDir, { recursive: true })
  const bytes = Buffer.from('mock-mac-zip-payload')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const sha512 = createHash('sha512').update(bytes).digest('base64')
  const zipPath = join(pendingDir, 'Loupist-0.3.16-macOS-arm64.zip')
  await writeFile(zipPath, bytes)

  await saveCachedDownloadReceipt(home, {
    version: '0.3.16',
    sha256,
    sha512,
    size: bytes.length,
    manifestSha256: sha('f')
  })

  const loaded = await loadVerifiedCachedDownload(home, cacheDir, '0.3.15')
  expect(loaded?.release.version).toBe('0.3.16')
  expect(loaded?.zipPath).toBe(zipPath)

  expect(await loadVerifiedCachedDownload(home, cacheDir, '0.3.16')).toBeNull()

  await writeFile(zipPath, 'corrupted')
  await saveCachedDownloadReceipt(home, {
    version: '0.3.16',
    sha256,
    sha512,
    size: bytes.length,
    manifestSha256: sha('f')
  })
  expect(await loadVerifiedCachedDownload(home, cacheDir, '0.3.15')).toBeNull()
})
