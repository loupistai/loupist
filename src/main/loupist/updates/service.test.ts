import { updateStatus, type LoupistUpdateState } from '../../../shared/loupist/updates'
import { verifiedDownload } from './verified-download'
import { createHash } from 'node:crypto'
import { reconcileUpdate, updateHandoff } from './handoff'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setMainHttpClient } from '../../network/http-client'
import { verifyMacZip } from './mac-release'
import { consentStaging } from '../../updater/mac-install/consent-staging'
import { updatePreferences } from './preferences'
import { ReleaseSession } from '../../updater/lifecycle/release-session'
import type { ReleaseSource } from '../../updater/lifecycle/release-source'
import { releasePage, checkLatestRelease, parseRelease } from './release'

const assets = [
  'SHA256SUMS',
  'RELEASE-METADATA.json',
  'Loupist-Windows-x64-setup.exe',
  'Loupist-macOS-arm64.dmg',
  'latest-mac.yml',
  'Loupist-0.3.3-macOS-arm64.zip'
].map((name) => ({
  name,
  state: 'uploaded',
  size: 410,
  digest: `sha256:${'d'.repeat(64)}`,
  browser_download_url: 'https://foreign.test/setup.exe'
}))
const release = {
  draft: false,
  prerelease: false,
  immutable: true,
  tag_name: 'v0.3.3',
  assets,
  html_url: 'https://foreign.test/'
}
const requests: {
  url: string
  credentials?: RequestCredentials
  redirect?: RequestRedirect
  headers: Headers
}[] = []
const opened: string[] = []
const services: ReleaseSession[] = []
let home: string
let respond: () => Response
const current = '0.3.2'

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'loupist-update-test-'))
  await mkdir(home, { recursive: true, mode: 0o700 })
  await chmod(home, 0o700)
  vi.stubEnv('HOME', home)
  vi.stubEnv('GH_TOKEN', 'unused-test-value')
  respond = () => Response.json(release, { headers: { etag: 'W/"abcdef"' } })
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (url, init) => {
      requests.push({
        url,
        credentials: init?.credentials,
        redirect: init?.redirect,
        headers: new Headers(init?.headers)
      })
      return respond()
    }
  })
})

afterEach(async () => {
  for (const service of services.splice(0)) {
    service.stop()
  }
  vi.useRealTimers()
  vi.unstubAllEnvs()
  setMainHttpClient(null)
  requests.length = opened.length = 0
  await rm(home, { recursive: true, force: true })
})

async function create(
  channel: 'disabled' | 'store' | 'mac' | 'nsis',
  install?: {
    download: NonNullable<ReleaseSource['download']>
    restart: NonNullable<ConstructorParameters<typeof ReleaseSession>[0]['restart']>
  }
) {
  const updates = new ReleaseSession({
    current,
    channel,
    trace: () => {},
    restart: install?.restart,
    preferences: await updatePreferences(home),
    publish: () => {},
    source: {
      check: checkLatestRelease,
      download: install?.download,
      open: async (url) => {
        opened.push(releasePage(url))
      }
    }
  })
  services.push(updates)
  return updates
}

it('does not let a disabled or Store session start discovery or open a release even by direct commands', async () => {
  for (const channel of ['disabled', 'store'] as const) {
    const updates = await create(channel)
    await updates.command('enable')
    await updates.checkAutomatically()
    await updates.command('check')
    for (const action of ['view', 'download', 'restart']) {
      await updates.command(action, '0.3.3')
    }
    expect(updates.snapshot()).toMatchObject({
      channel,
      status: 'idle',
      canCheck: false,
      canInstall: false
    })
  }
  expect(requests).toHaveLength(0)
  expect(opened).toEqual([])
})

it('isolates Store polling from release discovery and keeps an offer when offline', async () => {
  vi.useFakeTimers()
  const checks: AbortSignal[] = []
  let offline = false
  const session = new ReleaseSession({
    channel: 'store',
    current,
    trace: () => {},
    publish: () => {},
    source: {
      check: checkLatestRelease,
      open: async (v) => {
        opened.push(releasePage(v))
      },
      download: async () => {
        throw new Error('Unexpected download')
      }
    },
    store: {
      check: async (signal) => {
        checks.push(signal)
        if (offline) {
          throw new Error('Store unavailable')
        }
        return true
      },
      open: async () => {
        opened.push('Store')
      }
    }
  })
  services.push(session)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(session.snapshot()).toMatchObject({
    channel: 'store',
    status: 'available',
    canCheck: true,
    canInstall: false
  })
  await session.command('dismiss')
  await vi.advanceTimersByTimeAsync(6 * 3600000)
  expect(checks).toHaveLength(2)
  expect(session.snapshot().dismissed).toBe(true)
  await session.command('show')
  expect(session.snapshot().dismissed).toBe(false)
  offline = true
  await session.checkAutomatically()
  expect(session.snapshot().failure).toBeUndefined()
  await Promise.all([session.command('check'), session.command('check')])
  expect(checks).toHaveLength(4)
  expect(session.snapshot()).toMatchObject({ status: 'available', failure: 'store-check' })
  for (const action of ['view', 'download', 'restart', 'open-store']) {
    await session.command(action, '0.3.3')
  }
  await session.command('open-store')
  expect(requests).toEqual([])
  expect(opened).toEqual(['Store'])
})

it('keeps live transfer data only during download and requires re-entry after dismissal', async () => {
  const states: LoupistUpdateState[] = []
  const session = new ReleaseSession({
    channel: 'mac',
    current,
    preferences: await updatePreferences(home),
    trace: () => {},
    publish: (state) => states.push(state),
    source: {
      check: checkLatestRelease,
      open: async () => {},
      download: async (version, _, progress) => {
        progress({ percent: 42, transferred: 172, total: 410, bytesPerSecond: 86 })
        progress({ percent: 100, transferred: 410, total: 410, bytesPerSecond: 100 })
        return { version, stage: async () => {}, quitAndInstall: () => {} }
      }
    },
    restart: async () => {}
  })
  services.push(session)
  expect(session.snapshot().status).toBe('idle')
  await session.command('check')
  await session.command('download', '0.3.3')
  expect(states.map((s) => updateStatus(s).state)).toEqual([
    'checking',
    'available',
    'downloading',
    'downloading',
    'downloading',
    'downloaded'
  ])
  expect(states.slice(2, 5).map((s) => updateStatus(s))).toMatchObject([
    { percent: 0 },
    { percent: 42 },
    { percent: 100 }
  ])
  expect(states[3].progress).toEqual({
    percent: 42,
    transferred: 172,
    total: 410,
    bytesPerSecond: 86
  })
  expect(session.snapshot().progress).toBeUndefined()
  await session.command('dismiss', '0.3.3')
  expect(session.snapshot()).toMatchObject({ status: 'ready', dismissed: true })
  // Settings stays actionable after "Later" dismisses the sidebar notice.
  await session.command('restart', '0.3.3')
  expect(session.snapshot().status).toBe('restarting')
  expect(updateStatus(session.snapshot())).toMatchObject({ state: 'downloaded', installing: true })
})

it('coalesces metadata requests and opens only the pending stable tag on direct installs', async () => {
  for (const channel of ['nsis', 'mac'] as const) {
    const updates = await create(channel)
    await updates.command('check', 'https://foreign.test/')
    await Promise.all([updates.command('check'), updates.command('check')])
    await updates.command('download', '0.3.3')
    await updates.command('restart', '0.3.3')
    await updates.command('view', '0.3.4')
    await updates.command('view', '0.3.3', 'https://foreign.test/')
    expect(updates.snapshot()).toMatchObject({ channel, status: 'available', canInstall: false })
    await updates.command('view', '0.3.3')
  }
  expect(opened).toEqual(Array(4).fill('https://github.com/loupistai/loupist/releases/tag/v0.3.3'))
  expect(requests).toHaveLength(2)
  for (const request of requests) {
    expect(request.url).toBe('https://api.github.com/repos/loupistai/loupist/releases/latest')
    expect(request.redirect).toBe('error')
    expect(request.credentials).toBe('omit')
    expect([...request.headers.keys()]).toEqual(['accept', 'user-agent'])
  }
})

it('rejects ambiguous or incomplete releases and never offers a downgrade', () => {
  for (const tag_name of ['v0.3.2', 'v0.2.9']) {
    expect(parseRelease({ ...release, tag_name }, current, 'nsis')).toBeNull()
  }
  for (const patch of [
    { draft: true },
    { prerelease: true },
    { immutable: false },
    { tag_name: 'v0.3.3-beta.2' },
    { tag_name: 'v0.3.3/evil' },
    { assets: assets.slice(1) },
    { assets: [...assets, assets[0]] },
    { assets: [{ ...assets[0], digest: 'bad' }, ...assets.slice(1)] }
  ]) {
    expect(() => parseRelease({ ...release, ...patch }, current, 'nsis')).toThrow()
  }
  expect(() => parseRelease({ ...release, assets: assets.slice(0, -1) }, current, 'mac')).toThrow()
  expect(() =>
    parseRelease(
      { ...release, assets: assets.filter((a) => !a.name.endsWith('.exe')) },
      current,
      'nsis'
    )
  ).toThrow()
})

it('rejects redirects, oversized bodies and unsolicited 304 responses', async () => {
  for (const response of [
    Response.redirect('https://foreign.test/'),
    new Response(null, { status: 304 }),
    Response.json(release, { headers: { 'Content-Length': '900000' } })
  ]) {
    respond = () => response
    expect((await (await create('nsis')).command('check')).status).toBe('error')
  }
})

it('keeps two consent decisions independent and never prepares an install in the background', async () => {
  const sentinel = join(home, 'Library', 'Caches', 'com.stablyai.orca.ShipIt')
  await mkdir(sentinel, { recursive: true })
  await writeFile(join(sentinel, 'ShipItState.plist'), 'preserve')
  const operations: string[] = []
  const updates = await create('mac', {
    download: async (version, artifact) => {
      operations.push(`download ${version} ${artifact.size}`)
      return {
        stage: async () => {
          operations.push('stage')
        },
        quitAndInstall: () => {
          operations.push('restart')
        }
      }
    },
    restart: async (update) => {
      await update.stage()
      update.quitAndInstall()
    }
  })
  await updates.checkAutomatically()
  expect(updates.snapshot()).toMatchObject({ status: 'available', canInstall: true })
  await updates.command('view', '0.3.3')
  await updates.command('restart', '0.3.3')
  await updates.command('download', '0.3.2')
  // Manual release link stays reachable on macOS offers as a non-dead-end fallback.
  expect(opened).toEqual(['https://github.com/loupistai/loupist/releases/tag/v0.3.3'])
  expect(operations).toEqual([])
  await Promise.all([updates.command('download', '0.3.3'), updates.command('download', '0.3.3')])
  expect(updates.snapshot()).toMatchObject({ status: 'ready', version: '0.3.3' })
  expect(operations).toEqual(['download 0.3.3 410'])
  await Promise.all([updates.command('restart', '0.3.3'), updates.command('restart', '0.3.3')])
  expect(operations).toEqual(['download 0.3.3 410', 'stage', 'restart'])
  expect(await readFile(join(sentinel, 'ShipItState.plist'), 'utf8')).toBe('preserve')
})

it('retries a failed handoff but requires a fresh download if the ZIP then fails verification', async () => {
  const native = Object.assign(new EventEmitter(), {
    getFeedURL: () => 'http://127.0.0.1:8282',
    checkForUpdates: () => {
      native.emit('update-downloaded')
    }
  })
  const path = join(home, 'update.zip')
  let handoff = false
  let installed = false
  const updates = await create('mac', {
    download: async (_version, artifact) => {
      await writeFile(path, 'Loupist')
      return consentStaging(
        native,
        () =>
          verifyMacZip(
            path,
            {
              ...artifact,
              size: 7,
              sha256: 'c34934e8d72760daf4549c4bae4a474236f6bb0aca17631ea706beae856d762c'
            },
            '0b902iJo/xqTy5EpkXKsWFWEzwksF/QKQ+QSsmDM0x5dAbOCk7IJbLthRWZ/gcW3ESDDin6oPrFswjf4ctnkpA=='
          ),
        () => {
          installed = true
        }
      )
    },
    restart: async (update) => {
      await update.stage(async () => {
        if (!handoff) {
          throw new Error('Unable to write handoff')
        }
      })
      update.quitAndInstall()
    }
  })
  await updates.command('check')
  await updates.command('download', '0.3.3')
  expect((await updates.command('restart', '0.3.3')).status).toBe('ready')
  handoff = true
  await writeFile(path, 'LoupisX')
  expect((await updates.command('restart', '0.3.3')).status).toBe('available')
  expect(installed).toBe(false)
  await updates.command('download', '0.3.3')
  await updates.command('restart', '0.3.3')
  expect(installed).toBe(true)
})

it('persists opt-out and rate limits across restarts without disabling manual checks', async () => {
  const service = await create('mac')
  expect(service.snapshot().automatic).toBe(true)
  await service.command('disable')
  service.stop()
  const reopened = await create('mac')
  await reopened.checkAutomatically()
  expect(requests).toHaveLength(0)
  respond = () => new Response(null, { status: 429, headers: { 'retry-after': '3600' } })
  expect((await reopened.command('check')).status).toBe('error')
  await reopened.command('enable')
  const throttled = await create('mac')
  await throttled.command('check')
  await throttled.checkAutomatically()
  expect(requests).toHaveLength(1)
})

it('snoozes one version across restart and conditional refreshes, with a newer release taking precedence', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const first = await create('nsis')
  await first.checkAutomatically()
  await first.command('dismiss', '0.3.3')
  first.stop()
  const start = Date.now()
  const hour = 3600000
  vi.setSystemTime(start + hour)
  const second = await create('nsis')
  await second.checkAutomatically()
  expect(second.snapshot().dismissed).toBe(true)
  vi.setSystemTime(start + 5 * hour)
  respond = () => new Response(null, { status: 304 })
  await second.checkAutomatically()
  expect(requests.at(-1)?.headers.get('if-none-match')).toBe('W/"abcdef"')
  expect(second.snapshot()).toMatchObject({ dismissed: true, version: '0.3.3' })
  vi.setSystemTime(start + 9 * hour)
  respond = () => Response.json({ ...release, tag_name: 'v0.3.4' })
  await second.checkAutomatically()
  expect(second.snapshot()).toMatchObject({ dismissed: false, version: '0.3.4' })
  await second.command('dismiss', '0.3.4')
  second.stop()
  vi.setSystemTime(start + 34 * hour)
  const third = await create('nsis')
  await third.checkAutomatically()
  expect(third.snapshot()).toMatchObject({ dismissed: false, version: '0.3.4' })
})

it('keeps a verified offer offline and lets a manual refresh supersede it while polling is off', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const service = await create('nsis')
  await service.command('disable')
  await service.command('check')
  await service.command('dismiss', '0.3.3')
  const reopened = await updatePreferences(home)
  expect(reopened.retryAt).toBe(0)
  respond = () => {
    throw new Error('offline')
  }
  vi.setSystemTime(Date.now() + 3600000)
  expect(await service.command('check')).toMatchObject({
    status: 'available',
    version: '0.3.3',
    failure: 'check'
  })
  expect(service.snapshot()).toMatchObject({
    status: 'available',
    version: '0.3.3',
    failure: 'check'
  })
  vi.setSystemTime(Date.now() + 3600000)
  respond = () => Response.json({ ...release, tag_name: 'v0.3.4' })
  expect(await service.command('check')).toMatchObject({
    version: '0.3.4',
    dismissed: false,
    automatic: false
  })
})

it('rejects upstream feed changes before native submission and permits only loopback during install', async () => {
  for (const url of [
    'https://orca.dev/',
    'https://github.com/stablyai/orca',
    'https://onorca.com/',
    'http://127.0.0.1:1234@orca.dev/'
  ]) {
    const native = Object.assign(new EventEmitter(), {
      getFeedURL: () => url,
      checkForUpdates: () => {
        throw new Error('unexpected request')
      }
    })
    const update = consentStaging(
      native,
      async () => {},
      () => {
        throw new Error('unexpected install')
      }
    )
    await expect(update.stage()).rejects.toMatchObject({ code: 'artifact' })
    expect(() => update.quitAndInstall()).toThrow()
  }
  const destinations: string[] = []
  const native = Object.assign(new EventEmitter(), {
    getFeedURL: () => 'http://127.0.0.1:1234/',
    checkForUpdates: () => {
      destinations.push(native.getFeedURL())
      native.emit('update-downloaded')
    }
  })
  const file = 'Loupist-0.3.3-macOS-arm64.zip'
  const data = Buffer.from('Loupist')
  const sha512 = createHash('sha512').update(data).digest('base64')
  const manifest = Buffer.from(
    JSON.stringify({
      version: '0.3.3',
      releaseDate: '2026-12-17T12:00:00.000Z',
      minimumSystemVersion: '22.5.0',
      vendor: { daemonProtocolVersion: 1000 },
      files: [{ url: file, sha512, size: data.length }],
      path: file,
      sha512
    })
  )
  const tagged = assets.map((a) => {
    const bytes = a.name === file ? data : a.name === 'latest-mac.yml' ? manifest : null
    return bytes
      ? {
          ...a,
          size: bytes.length,
          digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`
        }
      : a
  })
  respond = () => Response.json({ ...release, assets: tagged })
  await writeFile(
    join(home, 'app-update.yml'),
    JSON.stringify({
      provider: 'generic',
      updaterCacheDirName: 'loupist-updater',
      url: 'https://github.com/loupistai/loupist/releases/latest/download/',
      useMultipleRangeRequest: false
    })
  )
  let allows: (url: string) => boolean = () => false
  const session = await create('mac', {
    download: (version, metadata) =>
      verifiedDownload(version, metadata, {
        current,
        resources: home,
        cache: home,
        darwin: '23.0.0',
        native,
        session: (policy) => {
          allows = policy.allow
          return {
            fetch: async (url) => {
              if (!allows(String(url))) {
                throw new Error('Forbidden manifest')
              }
              destinations.push(String(url))
              return new Response(manifest)
            }
          }
        },
        async zip(_, url) {
          if (!allows(url)) {
            throw new Error('Forbidden ZIP')
          }
          destinations.push(url)
          const path = join(home, 'pending', file)
          await mkdir(join(home, 'pending'))
          await writeFile(path, data)
          return { path, install: () => destinations.push(native.getFeedURL()) }
        }
      }),
    restart: async (update) => {
      await update.stage()
      update.quitAndInstall()
    }
  })
  await session.command('check')
  expect((await session.command('download', '0.3.3')).status).toBe('ready')
  expect(destinations).toHaveLength(2)
  await session.command('restart', '0.3.3')
  expect([...requests.map((r) => r.url), ...destinations]).toEqual([
    'https://api.github.com/repos/loupistai/loupist/releases/latest',
    'https://github.com/loupistai/loupist/releases/download/v0.3.3/latest-mac.yml',
    'https://github.com/loupistai/loupist/releases/download/v0.3.3/Loupist-0.3.3-macOS-arm64.zip',
    'http://127.0.0.1:1234/',
    'http://127.0.0.1:1234/'
  ])
  expect(allows(destinations[1])).toBe(false)
})

it.skipIf(process.platform === 'win32')(
  'consumes a failed hop once and recognizes a newer manual installation',
  async () => {
    const mark = updateHandoff(home, '0.3.2', '0.3.3')
    await mark('requested')
    await mark('rollback')
    expect(await reconcileUpdate(home, '0.3.2')).toBeUndefined()
    await mark('uncertain')
    expect(await reconcileUpdate(home, '0.3.2')).toBe('interrupted')
    expect(await reconcileUpdate(home, '0.3.2')).toBeUndefined()
    await mark('ready')
    expect(await reconcileUpdate(home, '0.3.3')).toBe('installed')
    await mark('uncertain')
    await updateHandoff(home, '0.3.2', '0.3.3')('rollback')
    expect(await reconcileUpdate(home, '0.3.4')).toBe('installed')
    await mark('requested')
    await writeFile(join(home, '.loupist-upgrades', 'handoff.json'), '{')
    expect(await reconcileUpdate(home, '0.3.2')).toBe('handoff')
    expect(await reconcileUpdate(home, '0.3.2')).toBeUndefined()
  }
)
